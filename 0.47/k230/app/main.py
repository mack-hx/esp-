"""K230 智能公园视觉模块入口（CanMV MicroPython 胶水）。

部署形态：
  设备（CanMV K230 固件，CanMV IDE / VSCode 扩展运行或 /sdcard/main.py 开机自启）：
    /sdcard/main.py              ← 本文件
    /sdcard/app/park_proto.py / park_logic.py / board_profiles.py
    /sdcard/app/park_config.json ← 由 park_config.example.json 复制并填写实板参数
  本机 CPython 测试：run(hw=FakeHw) 注入假传感器/显示屏/UART，见 tests/test_app_stub.py。

硬件事实来源：0.47/k230/docs/canmv_api_facts.md。没有实机验证前，任何板级参数（UART 引脚、
Sensor id、显示驱动）都只能来自 park_config.json；tx_pin/rx_pin 为 null 时不初始化 UART。
"""
import sys
import os

_here = "/sdcard/app"
try:
    _here = __file__.rsplit("/", 1)[0]
except Exception:
    pass
for _p in (_here + "/app", _here, "/sdcard/app", "/sdcard"):
    if _p not in sys.path:
        sys.path.append(_p)

import time

import park_proto
import park_logic
from park_logic import ParkBrain, load_config, map_zone, FW_NAME, FW_VERSION
from board_profiles import get_profile, list_profiles
from park_proto import LineReader

CONFIG_CANDIDATES = ("/sdcard/park_config.json", "/sdcard/app/park_config.json", _here + "/park_config.json")

_UART_IDS = {"UART1": "UART1", "UART2": "UART2", "UART3": "UART3", "UART4": "UART4", "UART0": "UART0", "UART5": "UART5"}


def _code(status):
    """把详细状态（ok:xxx / fail: xxx / error: xxx）压成 HELLO 用的状态码。"""
    return str(status).split(":")[0].split(" ")[0]


def _default_now():
    # 优先用单调时钟，墙钟回退不会让心跳停摆；主机 CPython 无 ticks_ms 时退回 monotonic。
    try:
        return int(time.ticks_ms())
    except Exception:
        return int(time.monotonic() * 1000)


def _exists(path):
    # 部分 MicroPython 移植没有 os.path.exists；只用 os.stat 判断。
    try:
        os.stat(path)
        return True
    except Exception:
        return False


def _default_sleep_ms(ms):
    s = ms / 1000.0
    if hasattr(time, "sleep_ms"):
        time.sleep_ms(int(ms))
    else:
        time.sleep(s)


def _import_hw():
    """在真实 CanMV 固件上导入硬件类；缺库时抛 ImportError 由调用方记录。"""
    from media.sensor import Sensor
    from media.display import Display
    from media.media import MediaManager
    from machine import UART, FPIOA
    return {"Sensor": Sensor, "Display": Display, "MediaManager": MediaManager, "UART": UART, "FPIOA": FPIOA}


class _Session(object):
    """一次运行的硬件会话与状态汇总；所有失败只降级不抛出。"""

    def __init__(self, cfg, prof):
        self.cfg = cfg
        self.prof = prof
        self.uart_status = "disabled"
        self.camera_status = "off"
        self.display_status = "off"
        self.uart = None
        self.sensor = None
        self.display = None
        self.media = None
        self.reader = LineReader()
        self.tx_log = []
        self.tx_errors = 0
        self.uart_errors = 0
        self.camera_errors = 0
        self.overflows = 0
        self.vision_reported = 0
        self.iterations = 0
        self.exit_reason = "max_frames"
        self.profile_error = None
        self.lcd_state = "off"
        self.note = ""

    def open_uart(self, hw):
        if not self.cfg.get("uart_enabled", True):
            self.uart_status = "disabled"
            return
        uart_cfg = self.prof["uart"]
        tx = uart_cfg.get("tx_pin")
        rx = uart_cfg.get("rx_pin")
        if tx is None or rx is None:
            self.uart_status = "no-pins"
            return
        UART = hw.get("UART")
        FPIOA = hw.get("FPIOA")
        if UART is None or FPIOA is None:
            self.uart_status = "no-driver"
            return
        try:
            uid = uart_cfg.get("id", "UART1")
            if hasattr(UART, uid):
                uid = getattr(UART, uid)
            fpioa = FPIOA()
            fpioa.set_function(tx, getattr(FPIOA, uart_cfg.get("tx_func", "UART1_TXD")))
            fpioa.set_function(rx, getattr(FPIOA, uart_cfg.get("rx_func", "UART1_RXD")))
            self.uart = UART(uid, baudrate=int(uart_cfg.get("baudrate", 115200)),
                             bits=UART.EIGHTBITS, parity=UART.PARITY_NONE, stop=UART.STOPBITS_ONE)
            self.uart_status = "ok"
        except Exception as e:  # 硬件缺失/参数错：记录并继续无串口运行
            self.uart = None
            self.uart_status = "error: %s" % (e,)

    def open_camera(self, hw, disp_cfg):
        Sensor = hw.get("Sensor")
        Display = hw.get("Display")
        MediaManager = hw.get("MediaManager")
        if Sensor is None or Display is None or MediaManager is None:
            self.camera_status = "no-driver"
            return
        mode = disp_cfg.get("mode", self.cfg.get("display", "auto"))
        fs = self.prof["framesize"]
        if mode != "off":
            # 显示是可选外设：屏驱动失败不能拖累摄像头/串口，降级为无屏识别
            drv = disp_cfg.get("driver", "ST7701")
            try:
                drv_val = getattr(Display, drv) if isinstance(drv, str) else drv
                # CanMV Display.init 是返回 None 的 staticmethod；show_image/deinit 也在类上调用。
                Display.init(drv_val, width=int(disp_cfg.get("width", 800)),
                             height=int(disp_cfg.get("height", 480)),
                             to_ide=bool(disp_cfg.get("to_ide", True)))
                self.display = Display
                self.display_status = "ok:%s" % (drv,)
                self.lcd_state = "ok"
            except Exception as e:
                self.display = None
                self.display_status = "fail: %s" % (e,)
                self.lcd_state = "fail"
        try:
            self.media = MediaManager
            MediaManager.init()
            sid = disp_cfg.get("sensor_id")
            if sid is None:
                sensor = Sensor(width=int(fs["width"]), height=int(fs["height"]))
            else:
                sensor = Sensor(id=sid, width=int(fs["width"]), height=int(fs["height"]))
            sensor.reset()
            sensor.set_framesize(width=int(fs["width"]), height=int(fs["height"]))
            fmt = disp_cfg.get("pixformat", "RGB565")
            sensor.set_pixformat(getattr(Sensor, fmt))
            sensor.run()
            self.sensor = sensor
            self.camera_status = "ok"
        except Exception as e:
            self.sensor = None
            self.camera_status = "fail: %s" % (e,)
            self.lcd_state = "fail" if self.display else self.lcd_state

    def close(self):
        if self.sensor is not None:
            try:
                self.sensor.stop()
            except Exception:
                pass
            self.sensor = None
        if self.display is not None:
            try:
                self.display.deinit()
            except Exception:
                pass
            self.display = None
        if self.media is not None:
            try:
                self.media.deinit()
            except Exception:
                pass
            self.media = None
        if self.uart is not None:
            try:
                self.uart.deinit()
            except Exception:
                pass
            self.uart = None

    def send(self, line):
        if line is None:
            return
        self.tx_log.append(line)
        if self.uart is None:
            return
        try:
            self.uart.write(line.encode())
        except Exception:
            self.tx_errors += 1


def _extract_qr(img):
    """返回 (首个二维码 payload 或 None, 本帧识别个数)。find_qrcodes 返回值按 None/空 双重防御。"""
    try:
        codes = img.find_qrcodes()
    except Exception:
        return None, 0
    if not codes:
        return None, 0
    try:
        count = len(codes)
    except Exception:
        count = 0
    for code in codes:
        payload = None
        try:
            payload = code.payload()
        except Exception:
            try:
                payload = code[4]
            except Exception:
                payload = None
        if payload:
            return payload, count if count > 0 else 1
    return None, count


def run(config_path=None, max_frames=None, clock=None, sleep=None, hw=None, verbose=False):
    """运行 K230 视觉模块主循环，返回可复核的 summary dict。

    参数：
      config_path: park_config.json 路径；None 时按 CONFIG_CANDIDATES 查找，找不到用默认配置。
      max_frames:  最多迭代帧数；None 表示一直运行直到 KeyboardInterrupt。
      clock:       返回单调毫秒的函数；默认 time.time()*1000。
      sleep:       sleep_ms(ms) 函数；默认 time.sleep_ms / time.sleep。
      hw:          硬件类字典 {"Sensor","Display","MediaManager","UART","FPIOA"}；None 时从 CanMV 固件导入。
      verbose:     向 stdout 打印每条 TX 帧。
    """
    now = clock or _default_now
    do_sleep = sleep or _default_sleep_ms
    poll_ms = 30
    cfg = load_config(config_path)
    if config_path is None:
        for cand in CONFIG_CANDIDATES:
            try:
                if _exists(cand):
                    cfg = load_config(cand)
                    break
            except Exception:
                pass
    vis = cfg.get("vision") or {}
    try:
        poll_ms = int(vis.get("poll_ms", 30))
    except Exception:
        poll_ms = 30
    if poll_ms < 0:
        poll_ms = 0
    if poll_ms > 1000:
        poll_ms = 1000

    profile_error = None
    try:
        prof = get_profile(cfg.get("board", "generic-canmv-k230"), cfg.get("board_overrides"))
    except Exception as e:
        profile_error = "%s" % (e,)
        prof = get_profile("generic-canmv-k230", cfg.get("board_overrides"))
    disp_cfg = dict(prof["display"])
    disp_cfg["mode"] = cfg.get("display", "auto")
    bo = cfg.get("board_overrides") or {}
    if isinstance(bo, dict) and bo.get("sensor_id") is not None:
        disp_cfg["sensor_id"] = bo.get("sensor_id")

    sess = _Session(cfg, prof)
    sess.profile_error = profile_error
    if hw is None:
        try:
            hw = _import_hw()
        except Exception as e:
            hw = {}
            sess.note = "no-canmv-runtime: %s" % (e,)
            sess.camera_status = "no-driver"
            if sess.uart_status == "disabled" and cfg.get("uart_enabled", True):
                sess.uart_status = "no-driver"

    start_ms = now()
    brain = ParkBrain(cfg, start_ms=start_ms)
    frames = 0
    try:
        sess.open_uart(hw)
        sess.open_camera(hw, disp_cfg)
        for line in brain.start(start_ms, camera=_code(sess.camera_status), lcd=sess.lcd_state, uart=_code(sess.uart_status)):
            sess.send(line)
            if verbose:
                print("TX", line.strip())
        while True:
            if max_frames is not None and sess.iterations >= max_frames:
                sess.exit_reason = "max_frames"
                break
            sess.iterations += 1
            t = now()
            # 1) 轮询 UART 接收
            if sess.uart is not None:
                try:
                    n = sess.uart.any() if hasattr(sess.uart, "any") else 0
                    if n:
                        data = sess.uart.read(n)
                        if data:
                            lines = sess.reader.feed(data)
                            brain.bad += sess.reader.overflow_count - sess.overflows
                            sess.overflows = sess.reader.overflow_count
                            for ln in lines:
                                for out in brain.on_rx(ln, t):
                                    sess.send(out)
                                    if verbose:
                                        print("TX", out.strip())
                except Exception:
                    sess.uart_errors += 1
            # 2) 摄像头取帧 + 二维码识别
            if sess.sensor is not None:
                try:
                    img = sess.sensor.snapshot()
                    if img is not None:
                        qr, _cnt = _extract_qr(img)
                        if sess.display is not None:
                            try:
                                sess.display.show_image(img)
                            except Exception:
                                pass
                        out = brain.on_image(qr, t, conf=100 if qr else 0)
                        if out is not None:
                            sess.vision_reported += 1
                            sess.send(out)
                            if verbose:
                                print("TX", out.strip())
                    else:
                        t = now()
                        out = brain.on_image(None, t, conf=0)
                        if out is not None:
                            sess.vision_reported += 1
                            sess.send(out)
                except Exception:
                    sess.camera_errors += 1
            # 3) 定时帧：HELLO 重试 / HEARTBEAT / ACK
            t2 = now()
            for out in brain.tick(t2, camera=_code(sess.camera_status), lcd=sess.lcd_state, uart=_code(sess.uart_status)):
                sess.send(out)
                if verbose:
                    print("TX", out.strip())
            try:
                if "os" in sys.modules and hasattr(sys.modules["os"], "exitpoint"):
                    sys.modules["os"].exitpoint()
            except Exception:
                pass
            if sess.sensor is None:
                do_sleep(poll_ms)
    except KeyboardInterrupt:
        sess.exit_reason = "keyboard_interrupt"
    finally:
        sess.close()

    summary = {
        "fw": FW_NAME,
        "ver": FW_VERSION,
        "board": prof["name"],
        "profile_verified": False,
        "profile_error": sess.profile_error,
        "uart": sess.uart_status,
        "camera": sess.camera_status,
        "display": sess.display_status,
        "frames": brain.frames,
        "iterations": sess.iterations,
        "vision_reported": sess.vision_reported,
        "sent": len(sess.tx_log),
        "tx_errors": sess.tx_errors,
        "uart_errors": sess.uart_errors,
        "camera_errors": sess.camera_errors,
        "rx": brain.rx,
        "bad": brain.bad,
        "acked": brain.acked,
        "mode": brain.mode,
        "exit": sess.exit_reason,
        "note": sess.note,
        "tx_log": sess.tx_log,
    }
    return summary


if __name__ == "__main__":
    s = run(verbose=True)
    print("SUMMARY", s)

"""main.run 的 CPython 桩测试：不接任何真硬件，验证胶水层状态与帧序列。

FakeHw 模拟 CanMV 的 Sensor/Display/MediaManager/UART/FPIOA 类；这些测试只证明
逻辑与胶水正确，不证明 K230 上的真实引脚/驱动/摄像头可用。
"""
import copy
import json
import os
import sys
import tempfile
import unittest

APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app")
sys.path.insert(0, APP)
import main as M  # noqa: E402
import park_proto as P  # noqa: E402

EXAMPLE = os.path.join(APP, "park_config.example.json")


class Clock(object):
    def __init__(self, step=50):
        self.t = 0
        self.step = step

    def __call__(self):
        self.t += self.step
        return self.t


class Code(object):
    def __init__(self, payload):
        self._p = payload

    def payload(self):
        return self._p


class Img(object):
    def __init__(self, payloads):
        self._p = payloads

    def find_qrcodes(self):
        return [Code(p) for p in self._p]


def make_hw(payloads=("PARK-A01",), rx_blob=b"", camera_fail=False, write_fail=False, display_fail=False):
    state = {"frames_shown": 0, "deinit_media": 0, "display_deinit": 0, "sensor_stop": 0}

    class Sensor(object):
        RGB565 = "RGB565"

        def __init__(self, **kw):
            self.kw = kw

        def reset(self):
            if camera_fail:
                raise RuntimeError("boom")

        def set_framesize(self, **kw):
            pass

        def set_pixformat(self, fmt):
            pass

        def run(self):
            pass

        def snapshot(self):
            return Img(list(payloads))

        def stop(self):
            state["sensor_stop"] += 1

    class Display(object):
        # 与 CanMV 一致：init/show_image/deinit 都是类级 staticmethod，init 返回 None
        ST7701 = "ST7701"

        @staticmethod
        def init(drv, **kw):
            if display_fail:
                raise RuntimeError("no panel")
            return None

        @staticmethod
        def show_image(img):
            state["frames_shown"] += 1

        @staticmethod
        def deinit():
            state["display_deinit"] = state.get("display_deinit", 0) + 1

    class MediaManager(object):
        @staticmethod
        def init():
            pass

        @staticmethod
        def deinit():
            state["deinit_media"] += 1

    class UART(object):
        EIGHTBITS = 8
        PARITY_NONE = 0
        STOPBITS_ONE = 1
        instances = []

        def __init__(self, uid, **kw):
            self.uid = uid
            self.kw = kw
            self.written = bytearray()
            self._rx = bytearray(UART.next_rx)
            UART.next_rx = b""
            UART.instances.append(self)

        def any(self):
            return len(self._rx)

        def read(self, n):
            out = bytes(self._rx[:n])
            del self._rx[:n]
            return out

        def write(self, b):
            if write_fail:
                raise OSError("tx fail")
            self.written += b

        def deinit(self):
            pass

    UART.next_rx = rx_blob
    class FPIOA(object):
        UART1_TXD = "UART1_TXD"
        UART1_RXD = "UART1_RXD"

        instances = []

        def __init__(self):
            self.funcs = {}
            FPIOA.instances.append(self)

        def set_function(self, pin, fn):
            self.funcs[pin] = fn

    hw = {"Sensor": Sensor, "Display": Display, "MediaManager": MediaManager, "UART": UART, "FPIOA": FPIOA}
    return hw, state, UART, FPIOA


def parsed(summary):
    out = []
    for line in summary["tx_log"]:
        d = P.parse_line(line)
        assert d is not None, "invalid tx line: %r" % (line,)
        out.append(d)
    return out


class StubBase(unittest.TestCase):
    def setUp(self):
        with open(EXAMPLE, encoding="utf-8") as f:
            self.cfg = json.load(f)
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def write_cfg(self, mutate=None):
        cfg = copy.deepcopy(self.cfg)
        if mutate:
            mutate(cfg)
        path = os.path.join(self.tmp.name, "park_config.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(cfg, f)
        return path


class FullFlowTest(StubBase):
    def test_camera_uart_qr_heartbeat_ack_pong_flow(self):
        rx = (b"not-a-frame\n"
              + P.encode_frame(100, "CMD", {"cmd": "ping", "ts": 123}).encode()
              + P.encode_frame(101, "CMD", {"cmd": "set_heartbeat", "ms": 500}).encode())
        hw, state, UART, FPIOA = make_hw(rx_blob=rx)

        def pins(cfg):
            cfg["board_overrides"]["uart"]["tx_pin"] = 11
            cfg["board_overrides"]["uart"]["rx_pin"] = 12

        s = M.run(config_path=self.write_cfg(pins), max_frames=30, clock=Clock(50), sleep=lambda ms: None, hw=hw)
        self.assertEqual(s["exit"], "max_frames")
        self.assertEqual(s["iterations"], 30)
        self.assertEqual(s["uart"], "ok")
        self.assertEqual(s["camera"], "ok")
        self.assertEqual(s["display"], "ok:ST7701")
        self.assertEqual(s["frames"], 30)
        self.assertEqual(s["tx_errors"], 0)
        self.assertIsNone(s["profile_error"])
        self.assertEqual(s["note"], "")
        self.assertFalse(s["profile_verified"])  # 板级参数未经实机验证
        # 引脚按配置设置
        self.assertEqual(FPIOA.instances[-1].funcs, {11: "UART1_TXD", 12: "UART1_RXD"})
        # 所有 TX 都真正写进了 UART 字节流
        u = UART.instances[0]
        self.assertEqual(u.uid, "UART1")
        self.assertEqual(u.kw["baudrate"], 115200)
        self.assertEqual(bytes(u.written).decode(), "".join(s["tx_log"]))
        # 资源释放
        self.assertEqual(state["sensor_stop"], 1)
        self.assertEqual(state["deinit_media"], 1)
        self.assertGreater(state["frames_shown"], 0)

        frames = parsed(s)
        self.assertEqual(frames[0]["type"], "HELLO")
        self.assertEqual(frames[0]["data"]["fw"], "k230-park")
        self.assertEqual(frames[0]["data"]["camera"], "ok")
        self.assertEqual(frames[0]["data"]["lcd"], "ok")
        self.assertEqual(frames[0]["data"]["uart"], "ok")
        types = [f["type"] for f in frames]
        self.assertIn("VISION", types)
        self.assertIn("HEARTBEAT", types)
        self.assertIn("PONG", types)
        self.assertIn("ACK", types)
        # seq 严格单调递增
        seqs = [f["seq"] for f in frames]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(len(set(seqs)), len(seqs))
        # 二维码去抖后只上报一次（同一码持续出现）
        self.assertEqual(types.count("VISION"), 1)
        v = frames[types.index("VISION")]
        self.assertEqual(v["data"]["qr"], "PARK-A01")
        self.assertEqual(v["data"]["zone"], "rose-garden")
        # PONG 回显 ping 的 ts
        pong = frames[types.index("PONG")]
        self.assertEqual(pong["data"]["ts"], 123)
        # ACK 针对最后一条 CMD 的 seq
        acks = [f for f in frames if f["type"] == "ACK"]
        self.assertEqual(acks[0]["data"]["seq"], 101)
        # 心跳内容带自检字段
        hb = frames[types.index("HEARTBEAT")]
        for k in ("uptime", "fps10", "frames", "qr_seen", "rx", "bad"):
            self.assertIn(k, hb["data"])
        # RX 统计：2 条合法 CMD，1 行垃圾
        self.assertEqual(s["rx"], 2)
        self.assertEqual(s["bad"], 1)
        self.assertFalse(s["acked"])  # 桩 ESP32 未回 ACK，HELLO 重试状态不被误置
        self.assertEqual(s["vision_reported"], 1)


class NoPinsTest(StubBase):
    def test_null_pins_keeps_uart_uninitialised_but_logs_frames(self):
        hw, state, UART, _ = make_hw()
        s = M.run(config_path=self.write_cfg(), max_frames=6, clock=Clock(50), sleep=lambda ms: None, hw=hw)
        self.assertEqual(s["uart"], "no-pins")
        self.assertEqual(s["camera"], "ok")
        self.assertEqual(UART.instances, [])
        self.assertGreater(s["sent"], 0)
        self.assertEqual(parsed(s)[0]["type"], "HELLO")
        self.assertEqual(parsed(s)[0]["data"]["uart"], "no-pins")


class NoRuntimeTest(StubBase):
    def test_hw_none_on_cpython_degrades_with_note(self):
        s = M.run(config_path=self.write_cfg(), max_frames=4, clock=Clock(400), sleep=lambda ms: None, hw=None)
        self.assertEqual(s["exit"], "max_frames")
        self.assertTrue(s["note"].startswith("no-canmv-runtime:"))
        self.assertEqual(s["camera"], "no-driver")
        self.assertEqual(s["uart"], "no-pins")
        self.assertEqual(s["display"], "off")
        frames = parsed(s)
        self.assertEqual(frames[0]["data"]["camera"], "no-driver")
        self.assertEqual(frames[0]["data"]["lcd"], "off")
        self.assertIn("HEARTBEAT", [f["type"] for f in frames])


class CameraFailTest(StubBase):
    def test_camera_failure_degrades_but_heartbeat_continues(self):
        hw, state, UART, _ = make_hw(camera_fail=True)
        s = M.run(config_path=self.write_cfg(), max_frames=6, clock=Clock(200), sleep=lambda ms: None, hw=hw)
        self.assertTrue(s["camera"].startswith("fail: boom"))
        self.assertEqual(s["frames"], 0)
        self.assertEqual(s["exit"], "max_frames")
        frames = parsed(s)
        self.assertEqual(frames[0]["data"]["camera"], "fail")
        self.assertIn("HEARTBEAT", [f["type"] for f in frames])
        self.assertEqual(state["sensor_stop"], 0)
        self.assertEqual(s["tx_errors"], 0)


class BadBoardTest(StubBase):
    def test_unknown_board_falls_back_with_profile_error(self):
        hw, state, UART, _ = make_hw()
        s = M.run(config_path=self.write_cfg(lambda c: c.update(board="no-such-board")),
                  max_frames=3, clock=Clock(50), sleep=lambda ms: None, hw=hw)
        self.assertEqual(s["board"], "generic-canmv-k230")
        self.assertIn("unknown board profile", s["profile_error"])
        self.assertEqual(s["camera"], "ok")
        self.assertEqual(parsed(s)[0]["type"], "HELLO")


class DisplayFailTest(StubBase):
    def test_display_failure_does_not_block_camera(self):
        hw, state, UART, _ = make_hw(display_fail=True)
        s = M.run(config_path=self.write_cfg(), max_frames=5, clock=Clock(50), sleep=lambda ms: None, hw=hw)
        self.assertEqual(s["camera"], "ok")
        self.assertTrue(s["display"].startswith("fail: no panel"))
        self.assertEqual(s["frames"], 5)
        frames = parsed(s)
        self.assertEqual(frames[0]["data"]["camera"], "ok")
        self.assertEqual(frames[0]["data"]["lcd"], "fail")
        self.assertIn("VISION", [f["type"] for f in frames])
        self.assertEqual(state["frames_shown"], 0)


class TxErrorTest(StubBase):
    def test_uart_write_errors_are_counted_not_raised(self):
        hw, state, UART, _ = make_hw(write_fail=True)
        def pins(cfg):
            cfg["board_overrides"]["uart"]["tx_pin"] = 11
            cfg["board_overrides"]["uart"]["rx_pin"] = 12
        s = M.run(config_path=self.write_cfg(pins), max_frames=4, clock=Clock(50), sleep=lambda ms: None, hw=hw)
        self.assertEqual(s["uart"], "ok")
        self.assertGreater(s["sent"], 0)
        self.assertEqual(s["tx_errors"], s["sent"])
        self.assertEqual(s["exit"], "max_frames")


if __name__ == "__main__":
    unittest.main(verbosity=2)

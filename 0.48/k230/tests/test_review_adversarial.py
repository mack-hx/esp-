# -*- coding: utf-8 -*-
"""Round-3 对抗式审查新增测试（r7 代码原样运行；无硬件，全部主机桩/临时目录）。

约定：本文件只放审查新增的"失败暴露/回归"测试，不改任何既有测试。
每个 test_bug* 在当前 r7 代码上应当 FAIL，失败信息即缺陷证据；修复后应自动转绿。
- P1/P2 编号对应 docs/review_round3.md 的问题编号。
运行：python3 tests/test_review_adversarial.py
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
APP_DIR = os.path.join(ROOT, "app")
TOOLS_DIR = os.path.join(ROOT, "tools")
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

import main as M  # noqa: E402
import park_logic as L  # noqa: E402
import park_proto as P  # noqa: E402


def _load_tool(name):
    spec = importlib.util.spec_from_file_location("review_" + name, os.path.join(TOOLS_DIR, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


pack = _load_tool("k230_pack")
deploy = _load_tool("k230_deploy")


# --------------------------------------------------------------------------- helpers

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


def example_cfg():
    with open(os.path.join(APP_DIR, "park_config.example.json"), encoding="utf-8") as f:
        return json.load(f)


def with_pins(cfg):
    cfg["board_overrides"]["uart"]["tx_pin"] = 3
    cfg["board_overrides"]["uart"]["rx_pin"] = 4
    return cfg


def make_hw(payloads=(), rx_blob=b"", snapshot_raises=False, any_raises_once=False):
    """CanMV-faithful 最小桩。

    Display.init 按官方实现返回 None，show_image/deinit 是类级 staticmethod（不绑定实例）。
    现有 tests/test_app_stub.py 的 Display.init 返回实例，掩盖了 main.py 的用法错误。
    """
    calls = {"show_image": 0, "display_deinit": 0, "sensor_kwargs": [], "uart_kwargs": [],
             "media_init": 0, "media_deinit": 0}
    state = {"snapshot_raises": snapshot_raises, "any_raises_once": any_raises_once}

    class Sensor(object):
        RGB565 = "RGB565"

        def __init__(self, **kw):
            calls["sensor_kwargs"].append(dict(kw))

        def reset(self):
            pass

        def set_framesize(self, **kw):
            pass

        def set_pixformat(self, fmt):
            pass

        def run(self):
            pass

        def snapshot(self):
            if state["snapshot_raises"]:
                raise RuntimeError("snapshot boom")
            return Img(list(payloads))

        def stop(self):
            pass

    class Display(object):
        ST7701 = "ST7701"

        @staticmethod
        def init(drv, **kw):
            # canmv_k230 port/modules/modmedia.display.c: py_display_init_wrap ends with
            # "return mp_const_none;" and is registered as a @staticmethod object.
            return None

        @staticmethod
        def show_image(img):
            calls["show_image"] += 1

        @staticmethod
        def deinit():
            calls["display_deinit"] += 1

    class MediaManager(object):
        @staticmethod
        def init():
            calls["media_init"] += 1

        @staticmethod
        def deinit():
            calls["media_deinit"] += 1

    class UART(object):
        EIGHTBITS = 8
        PARITY_NONE = 0
        STOPBITS_ONE = 1

        def __init__(self, uid, **kw):
            self.uid = uid
            self.kw = kw
            self._rx = bytearray(rx_blob)
            self.written = bytearray()
            calls["uart_kwargs"].append(dict(kw))

        def any(self):
            if state["any_raises_once"]:
                state["any_raises_once"] = False
                raise OSError("uart boom")
            return len(self._rx)

        def read(self, n):
            out = bytes(self._rx[:n])
            del self._rx[:n]
            return out

        def write(self, b):
            self.written += b

        def deinit(self):
            pass

    class FPIOA(object):
        UART1_TXD = "UART1_TXD"
        UART1_RXD = "UART1_RXD"

        def set_function(self, pin, func):
            pass

    hw = {"Sensor": Sensor, "Display": Display, "MediaManager": MediaManager, "UART": UART, "FPIOA": FPIOA}
    return hw, calls


def run_main(cfg, hw, max_frames=8, step=50):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "park_config.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(cfg, f)
        return M.run(config_path=path, max_frames=max_frames, clock=Clock(step), sleep=lambda ms: None, hw=hw)


def kv1_line(seq, typ, payload):
    body = "%s|%s|%s" % (seq, typ, payload)
    return "KV1|" + body + "|" + P.crc16_hex(body) + "\n"


def frame_types(frames):
    out = []
    for f in frames:
        r = P.parse_line(f)
        out.append(r["type"] if r else None)
    return out


# --------------------------------------------------------------------------- P1 Display

class TestP1DisplayInit(unittest.TestCase):
    def test_bug_p1_display_init_return_none_disables_preview_and_deinit(self):
        hw, calls = make_hw()
        cfg = with_pins(example_cfg())
        s = run_main(cfg, hw, max_frames=8)
        # 官方 Display.init() 返回 None（见 make_hw 注释）；main.py 把返回值存进 self.display，
        # 之后用 `sess.display is not None` 判断，导致 show_image 与 deinit 都被跳过。
        self.assertGreater(calls["show_image"], 0,
                           "BUG-P1-DISPLAY: show_image calls=%d (expected >0); summary display=%r lcd=%r"
                           % (calls["show_image"], s["display"], [x for x in s["tx_log"] if "HELLO" in x]))
        self.assertGreaterEqual(calls["display_deinit"], 1,
                                "BUG-P1-DISPLAY: Display.deinit calls=%d (expected >=1 before MediaManager.deinit)"
                                % calls["display_deinit"])


# --------------------------------------------------------------------------- P1 VISION

class TestP1VisionEncoding(unittest.TestCase):
    def _stable_vision(self, qr, frames=5, now0=100):
        b = L.ParkBrain(None, start_ms=0)
        b.start(0)
        outs = []
        for i in range(frames):
            out = b.on_image(qr, now0 + i * 30, conf=100)
            if out is not None:
                outs.append(out)
        return outs, b

    def test_bug_p1_vision_cjk_70_within_256_bytes_never_emitted(self):
        qr = "汉" * 70  # UTF-8 210 bytes <= max_qr_chars 256
        outs, b = self._stable_vision(qr)
        self.assertTrue(outs,
                        "BUG-P1-VISION-CJK: qr %d UTF-8 bytes <= 256 produced no VISION frame; "
                        "dumps_compact JSON is %d chars > MAX_JSON_CHARS=%d; deb.last_reported()=%r (marked reported)"
                        % (len(qr.encode("utf-8")), len(P.dumps_compact({"qr": qr, "zone": None, "conf": 100})),
                           P.MAX_JSON_CHARS, b.deb.last_reported()))

    def test_bug_p1_vision_quote_heavy_ascii_never_emitted(self):
        qr = '"' * 220  # 220 bytes <= 256, plain ASCII but every char becomes \" in JSON
        outs, b = self._stable_vision(qr)
        self.assertTrue(outs,
                        "BUG-P1-VISION-QUOTE: 220-byte ASCII QR produced no VISION frame; JSON escaped length=%d > %d"
                        % (len(P.dumps_compact({"qr": qr, "zone": None, "conf": 100})), P.MAX_JSON_CHARS))

    def test_bug_p1_vision_300byte_cjk_not_byte_truncated(self):
        qr = "汉" * 100  # 300 UTF-8 bytes > 256: protocol says truncate to <=256 bytes and set trunc:true
        outs, b = self._stable_vision(qr)
        self.assertTrue(outs,
                        "BUG-P1-VISION-TRUNC: 300-byte CJK qr produced no VISION frame (truncation is by chars, "
                        "len()=%d <= 256, so trunc is False and JSON len=%d > %d)"
                        % (len(qr), len(P.dumps_compact({"qr": qr, "zone": None, "conf": 100})), P.MAX_JSON_CHARS))


# --------------------------------------------------------------------------- P2 protocol parser

class TestP2Parser(unittest.TestCase):
    def test_bug_p2_superscript_digit_seq_raises(self):
        line = kv1_line("²", "PING", "{}")
        try:
            got = P.parse_line(line)
        except Exception as e:  # noqa: BLE001
            self.fail("BUG-P2-SEQ-ISDIGIT: parse_line raised %s(%s) for seq '²'; it must return None, not raise "
                      "(main.run's catch then drops remaining lines in the same UART chunk)"
                      % (type(e).__name__, e))
        self.assertIsNone(got, "BUG-P2-SEQ-ISDIGIT: seq '²' accepted: %r" % (got,))

    def test_bug_p2_unicode_digit_seq_accepted(self):
        for d in ("١", "１"):
            with self.subTest(seq=d):
                got = P.parse_line(kv1_line(d, "PING", "{}"))
                self.assertIsNone(got,
                                  "BUG-P2-SEQ-UNICODE: non-ASCII digit seq %r accepted as seq=%r; C parse_seq only "
                                  "accepts ASCII 0-9" % (d, got and got.get("seq")))

    def test_bug_p2_json_nan_accepted(self):
        got = P.parse_line(kv1_line(1, "CMD", '{"cmd":"ping","ts":NaN}'))
        self.assertIsNone(got, "BUG-P2-JSON-NAN: json.loads accepted non-standard NaN; parsed data=%r"
                               % (got and got.get("data"),))


# --------------------------------------------------------------------------- P2 timers

class TestP2Timers(unittest.TestCase):
    def test_bug_p2_clock_backwards_stalls_heartbeat(self):
        b = L.ParkBrain({"heartbeat_ms": 1000}, start_ms=100000)
        b.start(100000)
        b.tick(101000)  # first tick anchors _last_hb_at
        self.assertIn("HEARTBEAT", frame_types(b.tick(102000)))
        self.assertEqual(frame_types(b.tick(5000)), [])  # wall clock jumps backwards
        emitted = 0
        for t in range(6000, 102001, 1000):  # 97 ticks / 96 s of wall time after the jump
            emitted += frame_types(b.tick(t)).count("HEARTBEAT")
        self.assertGreaterEqual(emitted, 90,
                                "BUG-P2-BACKWARD-CLOCK: only %d HEARTBEATs in 97 ticks after clock went 102000->5000; "
                                "now_ms-last_hb_at is negative until wall clock catches up (main._default_now uses "
                                "time.time(), not a monotonic tick)" % emitted)


# --------------------------------------------------------------------------- P2 counters

class TestP2BadCounters(unittest.TestCase):
    def test_bug_p2_line_reader_overflow_not_counted_in_summary_bad(self):
        good = P.encode_frame(11, "CMD", '{"cmd":"ping","ts":7}')
        rx = b"A" * 600 + b"\n" + good.encode("ascii")
        hw, calls = make_hw(rx_blob=rx)
        s = run_main(with_pins(example_cfg()), hw, max_frames=6)
        self.assertEqual(s["rx"], 1)  # the overflow line did resync and ping was processed
        self.assertEqual(s["bad"], 1,
                         "BUG-P2-OVERFLOW-BAD: one overflowed line dropped by LineReader is not reflected in "
                         "brain.bad/summary (bad=%r); reader.overflow_count is never consumed by main.run"
                         % s["bad"])

    def test_bug_p2_camera_snapshot_exceptions_counted_as_bad_frames(self):
        hw, calls = make_hw(snapshot_raises=True)
        s = run_main(with_pins(example_cfg()), hw, max_frames=5)
        self.assertEqual(s["frames"], 0)
        self.assertEqual(s["bad"], 0,
                         "BUG-P2-CAMERA-BAD: 5 camera snapshot exceptions counted as bad=%r frames (HEARTBEAT 'bad' "
                         "is defined as bad-frame counter, not sensor error counter)" % s["bad"])

    def test_bug_p2_uart_exceptions_counted_as_bad_frames(self):
        hw, calls = make_hw(any_raises_once=True)
        s = run_main(with_pins(example_cfg()), hw, max_frames=4)
        self.assertEqual(s["rx"], 0)
        self.assertEqual(s["bad"], 0,
                         "BUG-P2-UART-BAD: UART.any() raising once (zero bytes received) set bad=%r" % s["bad"])


# --------------------------------------------------------------------------- P2 sensor_id

class TestP2SensorId(unittest.TestCase):
    def test_bug_p2_documented_board_overrides_sensor_id_ignored(self):
        cfg = with_pins(example_cfg())
        cfg["board_overrides"]["sensor_id"] = 2  # README documents this path
        hw, calls = make_hw()
        run_main(cfg, hw, max_frames=2)
        kw = calls["sensor_kwargs"][0]
        self.assertIn("id", kw,
                      "BUG-P2-SENSOR-ID: board_overrides.sensor_id=2 ignored; Sensor kwargs=%r "
                      "(only board_overrides.display.sensor_id is honored by main.py)" % (kw,))


# --------------------------------------------------------------------------- P1/P2 deploy tools

class TestReviewDeploy(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.base = self._td.name
        self.zip_path = pack.build(os.path.join(self.base, "dist"))["zip"]
        self.target = os.path.join(self.base, "fake-sdcard")
        os.makedirs(self.target)

    def tearDown(self):
        self._td.cleanup()

    def test_bug_p1_flash_follows_symlink_outside_target(self):
        deploy.flash(self.zip_path, self.target, now="20261226-000001")
        victim = os.path.join(self.base, "victim.txt")
        with open(victim, "w", encoding="utf-8") as f:
            f.write("ORIGINAL-VICTIM")
        os.remove(os.path.join(self.target, "main.py"))
        os.symlink(victim, os.path.join(self.target, "main.py"))
        deploy.flash(self.zip_path, self.target, now="20261226-000002")
        with open(victim, encoding="utf-8") as f:
            got = f.read()
        self.assertEqual(got, "ORIGINAL-VICTIM",
                         "BUG-P1-DEPLOY-SYMLINK: flash overwrote %r outside target via target/main.py symlink "
                         "(victim size %d)" % (victim, len(got)))

    def test_bug_p1_rollback_follows_symlink_outside_target(self):
        deploy.flash(self.zip_path, self.target, now="20261226-000001")
        r2 = deploy.flash(self.zip_path, self.target, now="20261226-000002")  # creates backup
        victim = os.path.join(self.base, "victim_rollback.txt")
        with open(victim, "w", encoding="utf-8") as f:
            f.write("KEEP-ME")
        os.remove(os.path.join(self.target, "main.py"))
        os.symlink(victim, os.path.join(self.target, "main.py"))
        deploy.rollback(self.target, r2["backup_dir"])
        with open(victim, encoding="utf-8") as f:
            got = f.read()
        self.assertEqual(got, "KEEP-ME",
                         "BUG-P1-DEPLOY-SYMLINK: rollback copy2 wrote through target/main.py symlink into %r "
                         "(victim size %d)" % (victim, len(got)))

    def test_bug_p2_same_second_backup_overwritten(self):
        deploy.flash(self.zip_path, self.target, now="20261226-000001")
        cfg_path = os.path.join(self.target, "park_config.json")
        with open(cfg_path, "w", encoding="utf-8") as f:
            f.write('{"version": "V2"}\n')
        r1 = deploy.flash(self.zip_path, self.target, now="20261226-140000")
        with open(cfg_path, "w", encoding="utf-8") as f:
            f.write('{"version": "V3"}\n')
        r2 = deploy.flash(self.zip_path, self.target, now="20261226-140000")
        # 同秒两次部署必须各自独立备份目录；第一份备份(含 V2)不能被第二份覆盖。
        self.assertNotEqual(r1["backup_dir"], r2["backup_dir"])
        with open(os.path.join(r1["backup_dir"], "park_config.json"), encoding="utf-8") as f:
            got = f.read()
        self.assertIn("V2", got,
                      "BUG-P2-BACKUP-COLLISION: two flashes sharing stamp 20261226-140000 reuse %r; first backup "
                      "V2 was overwritten, backup now holds %r" % (r2["backup_dir"], got))

    def test_bug_p2_rollback_leaves_new_files_and_marker(self):
        partial = os.path.join(self.base, "partial")
        os.makedirs(partial)
        with open(os.path.join(partial, "main.py"), "w", encoding="utf-8") as f:
            f.write("OLD-MAIN")
        r = deploy.flash(self.zip_path, partial, now="20261226-000001", force=True)
        self.assertEqual(r["restored"], 1)
        deploy.rollback(partial, r["backup_dir"])
        with open(os.path.join(partial, "main.py"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "OLD-MAIN")
        left = sorted(x for x in os.listdir(partial) if not x.startswith(".k230-backup"))
        self.assertEqual(left, ["main.py"],
                         "BUG-P2-ROLLBACK: rollback left deploy-created files/marker %r in target" % (left,))

    def test_bug_p2_autodetect_writes_unrelated_empty_dir(self):
        scan = os.path.join(self.base, "Volumes")
        unrelated = os.path.join(scan, "k230_usb_disk")
        os.makedirs(unrelated)
        saved = deploy.CANDIDATES
        deploy.CANDIDATES = []
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                code = deploy.main(["--bundle", self.zip_path, "--scan-root", scan])
        finally:
            deploy.CANDIDATES = saved
        wrote = sorted(os.listdir(unrelated))
        self.assertNotEqual(code, 0,
                            "BUG-P2-AUTODETECT: unrelated empty dir 'k230_usb_disk' was auto-selected; exit=%r wrote=%r"
                            % (code, wrote))


# --------------------------------------------------------------------------- C interop

C_PROBE_SRC = "\n".join([
    "#include \"k230_link.h\"",
    "#include <stdio.h>",
    "#include <string.h>",
    "int main(int argc, char **argv) {",
    "    char out[128];",
    "    int r;",
    "    if (argc < 3) return 2;",
    "    memset(out, 0, sizeof out);",
    "    r = k230_json_get_str(argv[1], argv[2], out, sizeof out);",
    "    printf(\"%d\\t%s\\n\", r, out);",
    "    return 0;",
    "}",
    "",
])


@unittest.skipUnless(shutil.which("gcc"), "gcc not available")
class TestCEscapedJson(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._td = tempfile.TemporaryDirectory()
        d = cls._td.name
        src = os.path.join(d, "probe.c")
        with open(src, "w", encoding="utf-8") as f:
            f.write(C_PROBE_SRC)
        exe = os.path.join(d, "probe")
        inc = os.path.join(ROOT, "esp32_ref")
        subprocess.check_call(["gcc", "-std=c99", "-Wall", "-Wextra", "-I", inc,
                               os.path.join(inc, "k230_link.c"), src, "-o", exe])
        cls.exe = exe

    @classmethod
    def tearDownClass(cls):
        cls._td.cleanup()

    def _call(self, json_text, key):
        out = subprocess.check_output([self.exe, json_text, key], encoding="utf-8")
        r, _, val = out.rstrip("\n").partition("\t")
        return int(r), val

    def test_bug_p1_c_python_encoded_cjk_qr_unreadable(self):
        # Python dumps_compact(ensure_ascii=True) always emits \uXXXX for CJK:
        # {"qr":"汉汉"} -> {"qr":"\u6c49\u6c49"}. C helper returns -1 on any backslash escape.
        r, val = self._call('{"qr":"\\u6c49\\u6c49","zone":null}', "qr")
        self.assertEqual((r, val), (1, "汉汉"),
                         "BUG-P1-C-UNICODE: k230_json_get_str returned (%r,%r) for Python-encoded CJK qr; expected "
                         "(1,'汉汉'). C parser cannot read any non-ASCII/escaped string value the K230 encoder emits."
                         % (r, val))

    def test_bug_p2_c_escaped_key_hides_following_keys(self):
        # A key containing an escaped quote before "cmd" makes json_find_top_value stop at '\' and return 0.
        r, val = self._call('{"a\\"b":1,"cmd":"ping","ts":123}', "cmd")
        self.assertEqual((r, val), (1, "ping"),
                         "BUG-P2-C-ESCAPED-KEY: escaped string key before 'cmd' made k230_json_get_str return "
                         "(%r,%r); all later top-level keys become unreadable (same for get_int)" % (r, val))


if __name__ == "__main__":
    unittest.main()

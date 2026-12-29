"""K230 仿真端 → 线上字节 → ESP32 C 参考解析器 的端到端互通测试（纯主机，无硬件）。

链路：tools/k230_sim.py（桩硬件跑 app/main.py 状态机）--wire-out--> 字节流
      --stdin--> tests/k230_rx_demo.c（链接 esp32_ref/k230_link.c）--> RX/SUMMARY。
同时把同一字节流交给 app/park_proto.py 解析，逐帧比对两端结果。
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")
if APP not in sys.path:
    sys.path.insert(0, APP)

import park_proto  # noqa: E402


def _parse_rx(out):
    frames, summary = [], None
    for line in out.splitlines():
        if line.startswith("RX "):
            seq, typ, js = line[3:].split(" ", 2)
            frames.append((int(seq.split("=", 1)[1]), typ.split("=", 1)[1], js.split("=", 1)[1]))
        elif line.startswith("SUMMARY "):
            kv = dict(x.split("=") for x in line.split()[1:])
            summary = (int(kv["good"]), int(kv["bad"]))
    return frames, summary


class InteropTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="k230_interop_")
        if shutil.which("gcc") is None:
            raise unittest.SkipTest("gcc 不可用，跳过 C 互通测试")
        cls.bin = os.path.join(cls.tmp, "k230_rx_demo")
        cmd = ["gcc", "-std=c99", "-Wall", "-Wextra", "-Werror", "-O2",
               "-I", os.path.join(ROOT, "esp32_ref"),
               os.path.join(ROOT, "esp32_ref", "k230_link.c"),
               os.path.join(ROOT, "tests", "k230_rx_demo.c"), "-o", cls.bin]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise AssertionError("参考接收端编译失败:\n" + r.stderr)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(getattr(cls, "tmp", ""), ignore_errors=True)

    def _sim(self, name, qr="PARK-A01", frames=6):
        wire = os.path.join(self.tmp, name)
        r = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "k230_sim.py"),
                            "--qr", qr, "--frames", str(frames), "--wire-out", wire],
                           capture_output=True)
        self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
        self.assertIn(b"# HOST-SIMULATION", r.stdout)
        with open(wire, "rb") as f:
            return f.read()

    def _rx(self, data):
        r = subprocess.run([self.bin], input=data, capture_output=True)
        self.assertEqual(r.stderr, b"")
        return r.returncode, _parse_rx(r.stdout.decode("ascii"))

    def _py(self, data):
        rd = park_proto.LineReader()
        out, bad = [], 0
        for line in rd.feed(data):
            d = park_proto.parse_line(line)
            if d is None:
                bad += 1
            else:
                out.append((d["seq"], d["type"], d["json"]))
        return out, bad, rd.pending(), rd.overflow_count

    def test_sim_wire_accepted_by_c_reference_receiver(self):
        data = self._sim("ok.bin")
        rc, (frames, summary) = self._rx(data)
        self.assertEqual(rc, 0)
        self.assertEqual(summary, (2, 0))
        self.assertEqual([(f[0], f[1]) for f in frames], [(0, "HELLO"), (1, "VISION")])
        self.assertIn('"uart":"no-pins"', frames[0][2])
        self.assertIn('"qr":"PARK-A01","zone":"rose-garden"', frames[1][2])
        self.assertIn('"ts":300', frames[1][2])

    def test_c_and_python_decode_identical_frames(self):
        data = self._sim("parity.bin")
        rc, (cframes, csum) = self._rx(data)
        pframes, pbad, ppending, pover = self._py(data)
        self.assertEqual(rc, 0)
        self.assertEqual(csum, (2, 0))
        self.assertEqual((len(pframes), pbad, ppending, pover), (2, 0, 0, 0))
        self.assertEqual(cframes, pframes)

    def test_no_qr_hello_then_heartbeat(self):
        # 无码场景：10 帧 × 100ms 达到 HEARTBEAT 周期(1000ms)，应只有 HELLO + HEARTBEAT，无 VISION。
        data = self._sim("noqr.bin", qr="", frames=10)
        rc, (frames, csum) = self._rx(data)
        self.assertEqual(rc, 0)
        self.assertEqual(csum, (2, 0))
        self.assertEqual([f[1] for f in frames], ["HELLO", "HEARTBEAT"])
        self.assertIn('"qr_seen":false', frames[1][2])
        self.assertIn('"fps10":100', frames[1][2])

    def test_tampered_payload_rejected_by_both(self):
        data = self._sim("tamper.bin")
        self.assertIn(b'"zone":"rose-garden"', data)
        tampered = data.replace(b'"zone":"rose-garden"', b'"zone":"rose-gardem"', 1)
        self.assertEqual(len(tampered), len(data))
        rc, (frames, csum) = self._rx(tampered)
        self.assertEqual(rc, 1)
        self.assertEqual(csum, (1, 1))
        self.assertEqual([f[1] for f in frames], ["HELLO"])
        pframes, pbad, ppending, pover = self._py(tampered)
        self.assertEqual([f[1] for f in pframes], ["HELLO"])
        self.assertEqual(pbad, 1)
        self.assertEqual(ppending, 0)
        self.assertEqual(pover, 0)

    def test_garbage_prefix_and_crlf_resync_in_c(self):
        data = self._sim("resync.bin")
        lines = data.split(b"\n")
        mixed = b"boot junk without newline\r\n" + lines[0] + b"\r\n" + lines[1] + b"\n"
        rc, (frames, csum) = self._rx(mixed)
        self.assertEqual(rc, 1)
        self.assertEqual([(f[0], f[1]) for f in frames], [(0, "HELLO"), (1, "VISION")])
        self.assertEqual(csum, (2, 1))


if __name__ == "__main__":
    unittest.main(verbosity=2)

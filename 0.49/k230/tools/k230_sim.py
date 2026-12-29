#!/usr/bin/env python3
"""K230 视觉模块主机仿真：用桩硬件跑 main.run，打印真实编码的串口帧序列。

用途：无 K230 实板时验证逻辑/帧格式/与 ESP32 参考解析器联调；结果明确是“主机仿真”，不是真机日志。
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "app"))
sys.path.insert(0, os.path.join(ROOT, "tests"))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import main as M  # noqa: E402
import park_proto as P  # noqa: E402
import test_app_stub as stub  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(description="主机仿真 K230 → ESP32 串口帧")
    ap.add_argument("--frames", type=int, default=40)
    ap.add_argument("--step-ms", type=int, default=50)
    ap.add_argument("--qr", default="PARK-A01", help="仿真识别到的二维码内容；空串表示无码")
    ap.add_argument("--config", default=os.path.join(ROOT, "app", "park_config.example.json"))
    ap.add_argument("--wire-out", default=None, help="把仿真 TX 字节流写入文件（可灌给串口桥/ESP32 解析器）")
    args = ap.parse_args(argv)
    payloads = (args.qr,) if args.qr else ()
    hw, state, UART, FPIOA = stub.make_hw(payloads=payloads)
    clk = stub.Clock(args.step_ms)
    s = M.run(config_path=args.config, max_frames=args.frames, clock=clk, sleep=lambda ms: None, hw=hw)
    print("# HOST-SIMULATION (stub hardware, not a real K230 run)")
    print("# summary: exit=%s iterations=%d uart=%s camera=%s display=%s frames=%d vision=%d sent=%d"
          % (s["exit"], s["iterations"], s["uart"], s["camera"], s["display"], s["frames"],
             s["vision_reported"], s["sent"]))
    print("# simulated monotonic clock ended at %d ms (step=%d ms per clock call)" % (clk.t, args.step_ms))
    for i, line in enumerate(s["tx_log"]):
        d = P.parse_line(line)
        ts = d["data"].get("ts", d["data"].get("uptime", ""))
        print("%3d ts=%-6s %-9s seq=%-3d %s" % (i, ts, d["type"], d["seq"], d["json"]))
    if args.wire_out:
        with open(args.wire_out, "w", encoding="ascii") as f:
            f.write("".join(s["tx_log"]))
        print("# wire written:", args.wire_out, sum(len(x) for x in s["tx_log"]), "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())

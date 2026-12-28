#!/usr/bin/env python3
"""r5 原始串口抓取: 把字节流原样存盘并写元数据, 用于烧录后启动/传感器/控制日志留证。

用法:
  python3 scripts/r5_serial_capture.py --list
  python3 scripts/r5_serial_capture.py [--port PORT] [--baud 230400] [--seconds N]
                                       [--out DIR] [--tag NAME] [--quiet] [--grep REGEX]

不给 --port 时只在 /dev/cu.usbmodem* 恰好一个时自动选择; 没有或多个都退出码 3, 不打开任何其他串口。
--seconds 0 (默认) 表示一直抓到 Ctrl-C。文件名带微秒并以独占方式创建, 不覆盖已有证据。
退出码: 0 抓到数据且正常结束(duration/sigint); 2 参数/依赖/打开失败; 3 无设备或多个候选;
        4 抓到 0 字节; 5 抓取中途设备读错误(芯片复位/拔线), 已落盘部分数据与元数据。
"""
import argparse
import datetime
import glob
import hashlib
import json
import os
import re
import sys
import time


def candidates():
    return sorted(glob.glob("/dev/cu.usbmodem*"))


def list_ports():
    ports = candidates()
    print(json.dumps({"usbmodem": ports, "all_cu": sorted(glob.glob("/dev/cu.*"))},
                     ensure_ascii=False, indent=2))
    return 0 if ports else 3


def main():
    ap = argparse.ArgumentParser(description="r5 serial raw capture")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--port")
    ap.add_argument("--baud", type=int, default=230400)
    ap.add_argument("--seconds", type=float, default=0)
    ap.add_argument("--out", default=".")
    ap.add_argument("--tag", default="serial")
    ap.add_argument("--quiet", action="store_true", help="不把原始字节回显到 stdout")
    ap.add_argument("--grep", help="只把匹配该正则的行另存到 .filtered.log")
    args = ap.parse_args()

    if args.list:
        return list_ports()

    if not args.tag or "/" in args.tag or ".." in args.tag:
        print("BAD_ARG: --tag 不能为空且不能含 / 或 ..", file=sys.stderr)
        return 2
    if args.baud <= 0 or args.seconds < 0:
        print("BAD_ARG: --baud 必须 >0, --seconds 必须 >=0", file=sys.stderr)
        return 2
    try:
        rx = re.compile(args.grep.encode()) if args.grep else None
    except re.error as e:
        print("BAD_ARG: --grep 正则无效: %s" % e, file=sys.stderr)
        return 2

    port = args.port
    if not port:
        cands = candidates()
        if not cands:
            print("NO_DEVICE: /dev/cu.usbmodem* 不存在; 等待用户接 USB 后重试", file=sys.stderr)
            return 3
        if len(cands) > 1:
            print("MULTIPLE_DEVICES: 多个 usbmodem 候选, 请用 --port 指定: %s" % " ".join(cands),
                  file=sys.stderr)
            return 3
        port = cands[0]
    if not os.path.exists(port):
        print("NO_DEVICE: 串口 %s 不存在" % port, file=sys.stderr)
        return 3

    try:
        import serial
    except ImportError as e:
        print("DEPENDENCY_MISSING: 需要 pyserial (%s)" % e, file=sys.stderr)
        return 2

    try:
        os.makedirs(args.out, exist_ok=True)
    except OSError as e:
        print("OUT_FAIL: 无法创建 %s: %s" % (args.out, e), file=sys.stderr)
        return 2
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    base = os.path.join(args.out, "%s_%s" % (args.tag, stamp))
    suffix = 1
    while any(os.path.exists(base + ext) for ext in (".log", ".json", ".filtered.log")):
        base = os.path.join(args.out, "%s_%s_%d" % (args.tag, stamp, suffix))
        suffix += 1
    log_path, meta_path = base + ".log", base + ".json"

    try:
        s = serial.Serial(port, args.baud, timeout=0.2)
    except (serial.SerialException, OSError) as e:
        print("OPEN_FAIL: %s: %s" % (port, e), file=sys.stderr)
        return 2

    print("capture %s @ %d -> %s" % (port, args.baud, log_path), file=sys.stderr, flush=True)
    start = time.time()
    deadline = start + args.seconds if args.seconds > 0 else None
    total, lines = 0, 0
    hasher = hashlib.sha256()
    pending = b""
    filt = None
    reason = "duration"
    if rx is not None:
        filt = open(base + ".filtered.log", "xb")
    try:
        with open(log_path, "xb") as f:
            while True:
                try:
                    chunk = s.read(4096)
                except (serial.SerialException, OSError, TypeError) as e:
                    reason = "device_error: %s" % e
                    print("\ndevice read error: %s" % e, file=sys.stderr, flush=True)
                    break
                if chunk:
                    f.write(chunk)
                    f.flush()
                    hasher.update(chunk)
                    total += len(chunk)
                    lines += chunk.count(b"\n")
                    pending += chunk
                    while b"\n" in pending:
                        line, pending = pending.split(b"\n", 1)
                        if filt is not None and rx.search(line):
                            filt.write(line + b"\n")
                    if filt is not None:
                        filt.flush()
                    if not args.quiet:
                        sys.stdout.buffer.write(chunk)
                        sys.stdout.buffer.flush()
                if deadline is not None and time.time() >= deadline:
                    break
    except KeyboardInterrupt:
        reason = "sigint"
    finally:
        try:
            s.close()
        except Exception:
            pass
        if filt is not None:
            if pending and rx.search(pending):
                filt.write(pending + b"\n")
            filt.close()
        end = time.time()
        meta = {
            "port": port,
            "baud": args.baud,
            "started_at": datetime.datetime.fromtimestamp(start).isoformat(timespec="seconds"),
            "ended_at": datetime.datetime.fromtimestamp(end).isoformat(timespec="seconds"),
            "elapsed_s": round(end - start, 3),
            "bytes": total,
            "newlines": lines,
            "stop_reason": reason,
            "log": os.path.basename(log_path),
            "log_sha256": hasher.hexdigest(),
            "note": "raw bytes as received; no reset or command was sent by this script",
        }
        with open(meta_path, "x", encoding="utf-8") as mf:
            json.dump(meta, mf, ensure_ascii=False, indent=2)
        print("\ncapture done: bytes=%d lines=%d elapsed=%.1fs stop_reason=%s -> %s" %
              (total, lines, end - start, reason.split(":")[0], meta_path), file=sys.stderr, flush=True)

    if reason.startswith("device_error"):
        return 5
    return 0 if total > 0 else 4


if __name__ == "__main__":
    sys.exit(main())

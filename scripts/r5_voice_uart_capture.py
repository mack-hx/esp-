#!/usr/bin/env python3
"""r5 语音模块 UART 取证: 原始抓取 + 智能公元(SmartPi)自定义帧解码。

协议来自 0.47/web/voice 生成的 park_voice_uart.h: 9600 8N1, 6 字节帧
    AA 55 <id> <cs> 55 AA, id in 1..254, cs = (AA^55^id^55^AA)^0x5A
本脚本只读串口/文件, 不发送任何字节, 不运行任何烧录工具。

用法:
  python3 scripts/r5_voice_uart_capture.py --decode-only RAW.log [--out DIR] [--tag voice]
  python3 scripts/r5_voice_uart_capture.py --port /dev/cu.xxx [--baud 9600] [--seconds N]
                                           [--out DIR] [--tag voice] [--quiet]
不给 --port 时仅当 USB 串口候选恰好一个才自动选择; 否则退出码 3。
退出码: 0 OK; 2 参数/依赖/打开失败; 3 无设备/多候选; 4 抓到 0 字节; 5 串口中途读错误。
证据: <out>/<tag>_<微秒>.log (原始字节), .csv (逐帧), .json (汇总, bytes/ids/frames/checksum 等)。
"""
import argparse
import csv
import datetime
import glob
import hashlib
import json
import os
import sys
import time

SYNC = b"\xaa\x55"
FRAME_LEN = 6
VALID_IDS = set(range(1, 255))


def candidates():
    pats = ["/dev/cu.usbmodem*", "/dev/cu.wchusbserial*", "/dev/cu.usbserial-*",
            "/dev/cu.SLAB_USBtoUART*"]
    out = []
    for p in pats:
        out.extend(glob.glob(p))
    return sorted(set(out))


def checksum(cmd_id):
    return (0xAA ^ 0x55 ^ cmd_id ^ 0x55 ^ 0xAA) ^ 0x5A


def hexs(b):
    return " ".join("%02X" % x for x in b)


class Decoder:
    """增量字节流解码: 处理任意分片与噪声; 只输出通过完整校验的帧。"""

    def __init__(self):
        self.buf = bytearray()
        self.offset = 0          # buf[0] 在整个流中的字节偏移
        self.frames = []         # dict(offset, id, cs, raw)
        self.invalid = []        # dict(offset, reason, raw)
        self.noise = 0

    def feed(self, data):
        self.buf.extend(data)
        while True:
            idx = self.buf.find(SYNC)
            if idx < 0:
                # 没有完整同步头: 只保留最后一个 0xAA (可能是下一帧帧头被分片), 其余全部计噪声
                if self.buf and self.buf[-1] == 0xAA:
                    drop = len(self.buf) - 1
                    self.noise += drop
                    self.offset += drop
                    del self.buf[:drop]
                else:
                    self.noise += len(self.buf)
                    self.offset += len(self.buf)
                    self.buf.clear()
                break
            if idx > 0:
                self.noise += idx
                del self.buf[:idx]
                self.offset += idx
            if len(self.buf) < 2:
                break
            if len(self.buf) < FRAME_LEN:
                break
            raw = bytes(self.buf[:FRAME_LEN])
            if raw[4] == 0x55 and raw[5] == 0xAA and raw[2] in VALID_IDS and raw[3] == checksum(raw[2]):
                self.frames.append({"offset": self.offset, "id": raw[2], "cs": raw[3], "raw": raw})
                del self.buf[:FRAME_LEN]
                self.offset += FRAME_LEN
                continue
            # 假帧头: 记录并前进 1 字节重新扫描
            reason = []
            if raw[4] != 0x55 or raw[5] != 0xAA:
                reason.append("bad_tail")
            if raw[2] not in VALID_IDS:
                reason.append("id_out_of_range")
            if raw[3] != checksum(raw[2]):
                reason.append("bad_checksum")
            self.invalid.append({"offset": self.offset, "reason": ",".join(reason), "raw": raw})
            del self.buf[:1]
            self.offset += 1

    def finish(self):
        trailing = len(self.buf)
        return {"trailing_bytes": trailing, "trailing_hex": hexs(self.buf)}


def write_outputs(out, tag, raw_path, raw_bytes, dec, meta):
    base = os.path.splitext(os.path.basename(raw_path))[0]
    csv_path = os.path.join(out, base + ".csv")
    json_path = os.path.join(out, base + ".json")
    suffix = 1
    while os.path.exists(csv_path) or os.path.exists(json_path):
        csv_path = os.path.join(out, "%s_%d.csv" % (base, suffix))
        json_path = os.path.join(out, "%s_%d.json" % (base, suffix))
        suffix += 1
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["index", "byte_offset", "id_dec", "id_hex", "cs_hex", "raw_hex", "checksum_ok"])
        for i, fr in enumerate(dec.frames, 1):
            w.writerow([i, fr["offset"], fr["id"], "%02X" % fr["id"], "%02X" % fr["cs"],
                        hexs(fr["raw"]), "true"])
    ids = {}
    for fr in dec.frames:
        ids[str(fr["id"])] = ids.get(str(fr["id"]), 0) + 1
    summary = dict(meta)
    summary.update({
        "raw_log": os.path.basename(raw_path),
        "raw_sha256": hashlib.sha256(raw_bytes).hexdigest(),
        "bytes": len(raw_bytes),
        "frames": len(dec.frames),
        "ids": ids,
        "invalid_headers": len(dec.invalid),
        "noise_bytes": dec.noise,
        "trailing": dec.finish(),
        "csv": os.path.basename(csv_path),
        "note": "decode only; valid frame requires AA55 id cs 55AA, id 1..254, checksum ok",
    })
    with open(json_path, "x", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    return csv_path, json_path, summary


def main():
    ap = argparse.ArgumentParser(description="r5 voice UART raw capture + SmartPi frame decode")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--port")
    ap.add_argument("--baud", type=int, default=9600)
    ap.add_argument("--seconds", type=float, default=0)
    ap.add_argument("--out", default=".")
    ap.add_argument("--tag", default="voice")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--decode-only", metavar="RAW_LOG")
    args = ap.parse_args()

    if args.list:
        c = candidates()
        print(json.dumps({"voice_candidates": c, "all_cu": sorted(glob.glob("/dev/cu.*"))}, indent=2))
        return 0 if c else 3
    if not args.tag or "/" in args.tag or ".." in args.tag:
        print("BAD_ARG: --tag 不能为空且不能含 / 或 ..", file=sys.stderr); return 2
    if args.baud <= 0 or args.seconds < 0:
        print("BAD_ARG: --baud>0, --seconds>=0", file=sys.stderr); return 2

    if args.decode_only:
        path = args.decode_only
        if not os.path.isfile(path):
            print("BAD_ARG: 文件不存在 %s" % path, file=sys.stderr); return 2
        data = open(path, "rb").read()
        dec = Decoder(); dec.feed(data)
        try:
            os.makedirs(args.out, exist_ok=True)
            csv_path, json_path, summary = write_outputs(
                args.out, args.tag, path, data, dec,
                {"mode": "decode-only", "source": path, "baud": args.baud,
                 "started_at": datetime.datetime.now().isoformat(timespec="seconds")})
        except OSError as e:
            print("OUT_FAIL: %s" % e, file=sys.stderr); return 2
        print("decoded frames=%d ids=%s invalid_headers=%d noise_bytes=%d trailing=%d" %
              (summary["frames"], summary["ids"], summary["invalid_headers"],
               summary["noise_bytes"], summary["trailing"]["trailing_bytes"]))
        print("csv=%s json=%s" % (csv_path, json_path))
        return 0

    port = args.port
    if not port:
        c = candidates()
        if not c:
            print("NO_DEVICE: 没有匹配的 USB 串口候选; 请接线后重试或用 --port 指定", file=sys.stderr); return 3
        if len(c) > 1:
            print("MULTIPLE_DEVICES: 候选多个, 请用 --port 指定: %s" % " ".join(c), file=sys.stderr); return 3
        port = c[0]
    if not os.path.exists(port):
        print("NO_DEVICE: 串口 %s 不存在" % port, file=sys.stderr); return 3
    try:
        import serial
    except ImportError as e:
        print("DEPENDENCY_MISSING: 需要 pyserial (%s)" % e, file=sys.stderr); return 2
    try:
        os.makedirs(args.out, exist_ok=True)
    except OSError as e:
        print("OUT_FAIL: %s" % e, file=sys.stderr); return 2
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    raw_path = os.path.join(args.out, "%s_%s.log" % (args.tag, stamp))
    while os.path.exists(raw_path):
        stamp += "x"; raw_path = os.path.join(args.out, "%s_%s.log" % (args.tag, stamp))
    try:
        s = serial.Serial(port, args.baud, timeout=0.2)
    except (serial.SerialException, OSError) as e:
        print("OPEN_FAIL: %s: %s" % (port, e), file=sys.stderr); return 2
    print("voice capture %s @ %d 8N1 -> %s" % (port, args.baud, raw_path), file=sys.stderr, flush=True)
    start = time.time(); deadline = start + args.seconds if args.seconds > 0 else None
    dec = Decoder(); all_bytes = bytearray(); reason = "duration"
    try:
        with open(raw_path, "xb") as f:
            while True:
                try:
                    chunk = s.read(4096)
                except (serial.SerialException, OSError, TypeError) as e:
                    reason = "device_error: %s" % e
                    print("\ndevice read error: %s" % e, file=sys.stderr, flush=True)
                    break
                if chunk:
                    f.write(chunk); f.flush(); all_bytes.extend(chunk); dec.feed(chunk)
                    if not args.quiet:
                        sys.stdout.buffer.write(chunk); sys.stdout.buffer.flush()
                if deadline is not None and time.time() >= deadline:
                    break
    except KeyboardInterrupt:
        reason = "sigint"
    finally:
        try:
            s.close()
        except Exception:
            pass
    end = time.time()
    meta = {"mode": "serial", "port": port, "baud": args.baud, "format": "8N1",
            "started_at": datetime.datetime.fromtimestamp(start).isoformat(timespec="seconds"),
            "ended_at": datetime.datetime.fromtimestamp(end).isoformat(timespec="seconds"),
            "elapsed_s": round(end - start, 3), "stop_reason": reason}
    csv_path, json_path, summary = write_outputs(args.out, args.tag, raw_path, bytes(all_bytes), dec, meta)
    print("\nvoice capture done: bytes=%d frames=%d ids=%s invalid_headers=%d stop_reason=%s -> %s" %
          (len(all_bytes), summary["frames"], summary["ids"], summary["invalid_headers"],
           reason.split(":")[0], json_path), file=sys.stderr, flush=True)
    if reason.startswith("device_error"):
        return 5
    return 0 if all_bytes else 4


if __name__ == "__main__":
    sys.exit(main())

"""K230 智能公园视觉逻辑（纯 Python，可在 CPython 测试与 CanMV MicroPython 上运行）。

不含任何硬件/CanMV 依赖：时间由调用方以单调毫秒传入。
"""
import os

FW_NAME = "k230-park"
FW_VERSION = "1.0.0"

DEFAULT_CONFIG = {
    "board": "generic-canmv-k230",
    "uart_enabled": True,
    "vision": {"stable_frames": 3, "absent_ms": 1500, "poll_ms": 30},
    "heartbeat_ms": 1000,
    "hello_interval_ms": 2000,
    "hello_max": 5,
    "ack_delay_ms": 100,
    "zone_map": {},
    "zone_prefix": {},
    "max_qr_chars": 256,
    "display": "auto",
}


def _merge(base, override):
    out = {}
    for k in base.keys():
        out[k] = base[k]
    if isinstance(override, dict):
        for k in override.keys():
            if k in out and isinstance(out[k], dict) and isinstance(override[k], dict):
                out[k] = _merge(out[k], override[k])
            else:
                out[k] = override[k]
    return out


def load_config(path=None):
    """读取 JSON 配置并与 DEFAULT_CONFIG 合并；文件不存在或非法时返回默认值。"""
    import json

    cfg = _merge(DEFAULT_CONFIG, {})
    if path:
        try:
            with open(path, "r") as f:
                raw = json.loads(f.read())
            if isinstance(raw, dict):
                cfg = _merge(cfg, raw)
        except Exception:
            cfg = _merge(DEFAULT_CONFIG, {})
    return cfg


def _truncate_utf8(s, max_bytes):
    """返回不超过 max_bytes 个 UTF-8 字节的最长前缀（不切断字符）。"""
    out = []
    total = 0
    for ch in s:
        n = len(ch.encode("utf-8"))
        if total + n > max_bytes:
            break
        out.append(ch)
        total += n
    return "".join(out)


def map_zone(payload, exact_map=None, prefix_map=None):
    """二维码内容 → 园区点位名：先精确匹配，再最长前缀匹配；未命中返回 None。"""
    if not payload:
        return None
    if exact_map and payload in exact_map:
        return exact_map[payload]
    best = None
    if prefix_map:
        for k in prefix_map.keys():
            if k and payload.startswith(k):
                if best is None or len(k) > len(best):
                    best = k
        if best is not None:
            return prefix_map[best]
    return None


class VisionDebouncer:
    """同一 payload 连续稳定 stable_frames 帧才上报；相同 payload 需连续缺失 absent_ms 后才允许再次上报。"""

    def __init__(self, stable_frames=3, absent_ms=1500):
        self.stable_frames = max(1, int(stable_frames))
        self.absent_ms = max(0, int(absent_ms))
        self._candidate = None
        self._count = 0
        self._last_reported = None
        self._absent_since = None

    def last_reported(self):
        return self._last_reported

    def qr_seen(self):
        return self._last_reported is not None

    def update(self, qr, now_ms):
        """qr: str 或 None。返回 None 或 {'qr': str}。"""
        if self._absent_since is not None and now_ms < self._absent_since:
            self._absent_since = now_ms
        if qr:
            if qr == self._candidate:
                self._count += 1
            else:
                self._candidate = qr
                self._count = 1
            if qr == self._last_reported:
                self._absent_since = None
                return None
            if self._last_reported is not None and self._absent_since is None:
                self._absent_since = now_ms
            if self._count >= self.stable_frames:
                self._last_reported = qr
                self._absent_since = None
                return {"qr": qr}
            return None
        self._candidate = None
        self._count = 0
        if self._last_reported is not None:
            if self._absent_since is None:
                self._absent_since = now_ms
            elif now_ms - self._absent_since >= self.absent_ms:
                self._last_reported = None
                self._absent_since = None
        return None


class ParkBrain:
    """协议状态机：HELLO/重试、VISION 去抖上报、HEARTBEAT、收 ACK/CMD 并应答。"""

    def __init__(self, config=None, start_ms=0):
        import park_proto

        self._proto = park_proto
        cfg = _merge(DEFAULT_CONFIG, config or {})
        self.cfg = cfg
        self.start_ms = start_ms
        self.seq = 0
        self.mode = "qr"
        self.frames = 0
        self.rx = 0
        self.bad = 0
        self._stamps = []

        vis = cfg.get("vision") or {}
        self.deb = VisionDebouncer(vis.get("stable_frames", 3), vis.get("absent_ms", 1500))
        self.heartbeat_ms = self._clamp(cfg.get("heartbeat_ms", 1000), 200, 10000)
        self.hello_interval_ms = max(200, int(cfg.get("hello_interval_ms", 2000)))
        self.hello_max = max(0, int(cfg.get("hello_max", 5)))
        self.ack_delay_ms = max(0, int(cfg.get("ack_delay_ms", 100)))
        self.max_qr_chars = max(8, int(cfg.get("max_qr_chars", 256)))
        self.zone_map = cfg.get("zone_map") or {}
        self.zone_prefix = cfg.get("zone_prefix") or {}

        self.acked = False
        self.hello_sent = 0
        self.next_hello_at = start_ms
        self._ack_seq = None
        self._ack_at = None
        self._last_hb_at = None
        self.encode_dropped = 0

    @staticmethod
    def _clamp(v, lo, hi):
        try:
            v = int(v)
        except Exception:
            v = lo
        if v < lo:
            return lo
        if v > hi:
            return hi
        return v

    def _next_seq(self):
        s = self.seq
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        return s

    def _emit(self, typ, obj, now_ms):
        line = self._proto.encode_frame(self._next_seq(), typ, obj)
        if line is None:
            # 超长帧不发送，但不得留下空洞影响对端对 seq 单调性的容忍（允许跳号）
            return None
        return line

    def hello_obj(self, camera="ok", lcd="off", uart="ok"):
        return {
            "fw": FW_NAME,
            "ver": FW_VERSION,
            "camera": camera,
            "lcd": lcd,
            "uart": uart,
        }

    def start(self, now_ms, camera="ok", lcd="off", uart="ok"):
        """启动时立即发首帧 HELLO。"""
        self.next_hello_at = now_ms
        return self.tick(now_ms, camera=camera, lcd=lcd, uart=uart)

    def _heartbeat_obj(self, now_ms):
        return {
            "uptime": max(0, now_ms - self.start_ms),
            "fps10": len(self._stamps) * 10,
            "frames": self.frames,
            "qr_seen": self.deb.qr_seen(),
            "rx": self.rx,
            "bad": self.bad,
            "mode": self.mode,
        }

    def tick(self, now_ms, camera="ok", lcd="off", uart="ok"):
        out = []
        if self._last_hb_at is not None and now_ms < self._last_hb_at:
            # 时钟回退：把节拍锚点拉到当前时刻，避免心跳/ACK 停摆到墙钟追上旧值
            self._last_hb_at = now_ms
        if self._ack_at is not None and now_ms < self._ack_at - self.ack_delay_ms:
            self._ack_at = now_ms
        if self._ack_seq is not None and self._ack_at is not None and now_ms >= self._ack_at:
            line = self._emit("ACK", {"seq": self._ack_seq}, now_ms)
            self._ack_seq = None
            self._ack_at = None
            if line:
                out.append(line)
        if (not self.acked) and self.hello_sent < self.hello_max and now_ms >= self.next_hello_at:
            line = self._emit("HELLO", self.hello_obj(camera, lcd, uart), now_ms)
            self.hello_sent += 1
            self.next_hello_at = now_ms + self.hello_interval_ms
            if line:
                out.append(line)
        if self._last_hb_at is None:
            self._last_hb_at = now_ms
        if now_ms - self._last_hb_at >= self.heartbeat_ms:
            self._last_hb_at = now_ms
            line = self._emit("HEARTBEAT", self._heartbeat_obj(now_ms), now_ms)
            if line:
                out.append(line)
        return out

    def on_image(self, qr, now_ms, conf=100):
        """每帧调用一次。qr 为该帧识别到的第一个二维码内容（str）或 None。

        返回 VISION 帧行或 None。idle 模式不推理也不计帧。
        """
        if self.mode != "qr":
            return None
        self.frames += 1
        self._stamps.append(now_ms)
        while self._stamps and (now_ms - self._stamps[0]) > 1000:
            self._stamps.pop(0)
        report = self.deb.update(qr, now_ms)
        if report is None:
            return None
        original = report["qr"]
        zone = map_zone(original, self.zone_map, self.zone_prefix)
        trunc = False
        payload = original
        # 按 UTF-8 字节做协议上限截断，不切断多字节字符
        if len(original.encode("utf-8")) > self.max_qr_chars:
            payload = _truncate_utf8(original, self.max_qr_chars)
            trunc = True
        # 转义后 JSON 仍需 ≤ MAX_JSON_CHARS（引号/反斜杠/CJK 会膨胀），超了继续收窄 qr
        while True:
            obj = {
                "qr": payload,
                "zone": zone,
                "conf": self._clamp(conf, 0, 100),
                "ts": now_ms,
            }
            if trunc:
                obj["trunc"] = True
            if len(self._proto.dumps_compact(obj)) <= self._proto.MAX_JSON_CHARS or not payload:
                break
            payload = payload[:-1]
            trunc = True
        line = self._emit("VISION", obj, now_ms)
        if line is None:
            self.encode_dropped += 1
        return line

    def on_rx(self, line, now_ms):
        """喂一行收到的字节/字符串。返回需要立即发送的帧列表（PONG）。"""
        parsed = self._proto.parse_line(line)
        if parsed is None:
            self.bad += 1
            return []
        self.rx += 1
        typ = parsed["type"]
        data = parsed["data"]
        if typ == "ACK":
            self.acked = True
            return []
        if typ != "CMD":
            return []
        out = []
        cmd = data.get("cmd")
        if cmd == "ping":
            line_out = self._emit("PONG", {"ts": data.get("ts", 0)}, now_ms)
            if line_out:
                out.append(line_out)
        elif cmd == "set_mode":
            val = data.get("value")
            if val in ("qr", "idle"):
                self.mode = val
                if val == "idle":
                    self._stamps = []
        elif cmd == "set_heartbeat":
            raw = data.get("ms", self.heartbeat_ms)
            try:
                raw = int(raw)
            except Exception:
                raw = self.heartbeat_ms
            self.heartbeat_ms = self._clamp(raw, 200, 10000)
        # 未知 CMD 同样回 ACK，保持前向兼容
        if self._ack_seq is None:
            self._ack_at = now_ms + self.ack_delay_ms
        self._ack_seq = parsed["seq"]
        return out

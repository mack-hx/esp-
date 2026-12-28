"""K230-Park-Link v1 帧编解码。

兼容 CPython 3.9+ 与 CanMV K230 MicroPython：不依赖 typing/dataclasses/struct，
JSON 由本模块手写序列化以保证两端输出确定、纯 ASCII。
协议见 ../PROTOCOL.md。
"""

PROTO_MAGIC = "KV1"
MAX_FRAME = 512
MAX_SEQ = 0xFFFFFFFF
MAX_JSON_CHARS = 440


def crc16_ccitt_false(data):
    """CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, 不反射, xorout 0."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    crc = 0xFFFF
    for b in data:
        crc ^= (b << 8)
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def crc16_hex(data):
    return "%04x" % crc16_ccitt_false(data)


def _esc_string(s):
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif o < 0x20:
            if ch == "\n":
                out.append("\\n")
            elif ch == "\r":
                out.append("\\r")
            elif ch == "\t":
                out.append("\\t")
            else:
                out.append("\\u%04x" % o)
        elif o < 0x7F:
            out.append(ch)
        elif o <= 0xFFFF:
            out.append("\\u%04x" % o)
        else:
            o -= 0x10000
            out.append("\\u%04x\\u%04x" % (0xD800 + (o >> 10), 0xDC00 + (o & 0x3FF)))
    out.append('"')
    return "".join(out)


def dumps_compact(obj):
    """确定性紧凑 JSON：dict 保持插入顺序，list 按序，字符串转义为非 ASCII 的 \\uXXXX。"""
    if obj is None:
        return "null"
    if obj is True:
        return "true"
    if obj is False:
        return "false"
    if isinstance(obj, int):
        return "%d" % obj
    if isinstance(obj, float):
        if obj != obj or obj in (float("inf"), float("-inf")):
            return "null"
        s = "%.6f" % obj
        s = s.rstrip("0")
        if s.endswith("."):
            s += "0"
        return s
    if isinstance(obj, str):
        return _esc_string(obj)
    if isinstance(obj, (bytes, bytearray)):
        return _esc_string(bytes(obj).decode("utf-8", "ignore"))
    if isinstance(obj, (list, tuple)):
        return "[" + ",".join([dumps_compact(x) for x in obj]) + "]"
    if isinstance(obj, dict):
        parts = []
        for k in obj.keys():
            parts.append(_esc_string(str(k)) + ":" + dumps_compact(obj[k]))
        return "{" + ",".join(parts) + "}"
    return _esc_string(str(obj))


def encode_frame(seq, typ, payload):
    """生成一行完整帧（含 '\\n'）。payload 可为 dict 或已序列化的 JSON 字符串。

    返回 None 表示 seq/type 非法或整行超过 MAX_FRAME 字节（调用方不得发送）。
    """
    if not isinstance(seq, int) or seq < 0 or seq > MAX_SEQ:
        return None
    if not isinstance(typ, str) or not _valid_type(typ):
        return None
    if not isinstance(payload, str):
        payload = dumps_compact(payload)
    if len(payload) > MAX_JSON_CHARS:
        return None
    body = "%d|%s|%s" % (seq, typ, payload)
    line = PROTO_MAGIC + "|" + body + "|" + crc16_hex(body) + "\n"
    if len(line) > MAX_FRAME:
        return None
    return line


def _valid_type(typ):
    if not typ or len(typ) > 10:
        return False
    for ch in typ:
        if not ("A" <= ch <= "Z" or "0" <= ch <= "9" or ch == "_"):
            return False
    return True


def _valid_crc_hex(s):
    if len(s) != 4:
        return False
    for ch in s:
        if not (ch in "0123456789abcdef"):
            return False
    return True


def _reject_constant(name):
    raise ValueError("non-standard JSON constant: %s" % (name,))


def parse_line(line):
    """解析一行。合法返回 {'seq','type','json','data'}，非法返回 None。"""
    import json

    if isinstance(line, (bytes, bytearray)):
        try:
            line = bytes(line).decode("utf-8")
        except Exception:
            return None
    if not isinstance(line, str):
        return None
    while line.endswith("\n") or line.endswith("\r"):
        line = line[:-1]
    if not line.startswith(PROTO_MAGIC + "|"):
        return None
    if len(line) < len(PROTO_MAGIC) + 8:
        return None
    sep = line.rfind("|")
    if sep < 0:
        return None
    crc_s = line[sep + 1:]
    if not _valid_crc_hex(crc_s):
        return None
    body = line[len(PROTO_MAGIC) + 1:sep]
    if crc16_hex(body) != crc_s:
        return None
    parts = body.split("|", 2)
    if len(parts) != 3:
        return None
    seq_s, typ, payload = parts
    if not seq_s or len(seq_s) > 10:
        return None
    for ch in seq_s:
        # 只认 ASCII 数字，与 C 参考解析器一致；str.isdigit() 会放过全角/上标
        if ch < "0" or ch > "9":
            return None
    seq = int(seq_s)
    if seq < 0 or seq > MAX_SEQ:
        return None
    if not _valid_type(typ):
        return None
    if len(payload) < 2 or payload[0] != "{" or payload[-1] != "}" or len(payload) > MAX_JSON_CHARS:
        return None
    try:
        try:
            data = json.loads(payload, parse_constant=_reject_constant)
        except TypeError:
            # MicroPython json.loads 不支持 parse_constant 关键字
            data = json.loads(payload)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    return {"seq": seq, "type": typ, "json": payload, "data": data}


class LineReader:
    """字节流 → 行。超过 max_len 仍未见 '\\n' 的残行丢弃并计数，等下一个 '\\n' 重新同步。"""

    def __init__(self, max_len=MAX_FRAME):
        self.max_len = max_len
        self._buf = bytearray()
        self.overflowed = False
        self.overflow_count = 0

    def feed(self, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        out = []
        for b in data:
            if b == 10:
                if self.overflowed:
                    self.overflowed = False
                    self._buf = bytearray()
                    continue
                out.append(bytes(self._buf))
                self._buf = bytearray()
                continue
            if self.overflowed:
                continue
            self._buf.append(b)
            if len(self._buf) >= self.max_len:
                self.overflowed = True
                self.overflow_count += 1
                self._buf = bytearray()
        return out

    def pending(self):
        return len(self._buf)

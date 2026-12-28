"""park_proto 单元测试：python3 0.47/k230/tests/test_park_proto.py"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
if APP not in sys.path:
    sys.path.insert(0, APP)

import park_proto as P  # noqa: E402


class CrcTest(unittest.TestCase):
    def test_crc16_ccitt_false_check_vector(self):
        # CRC-16/CCITT-FALSE 标准校验值 "123456789" = 0x29B1
        self.assertEqual(P.crc16_ccitt_false(b"123456789"), 0x29B1)
        self.assertEqual(P.crc16_hex("123456789"), "29b1")

    def test_crc_bytes_and_str_equal(self):
        self.assertEqual(P.crc16_ccitt_false("1|PING|{\"ts\":0}"), P.crc16_ccitt_false(b"1|PING|{\"ts\":0}"))

    def test_golden_vectors(self):
        # 与 esp32_ref 的 C 测试 test_k230_link_pc.c 共用同一组 (body -> crc)
        vectors = {
            "1|PING|{\"ts\":0}": "11a7",
            "1|CMD|{\"cmd\":\"ping\",\"ts\":1766760000000}": "580b",
            "0|HELLO|{\"fw\":\"k230-park\",\"ver\":\"1.0.0\",\"camera\":\"ok\",\"lcd\":\"off\",\"uart\":\"ok\"}": "f871",
            "5|VISION|{\"qr\":\"PARK-A01\",\"zone\":\"rose-garden\",\"conf\":100,\"ts\":5120}": "b155",
            "6|HEARTBEAT|{\"uptime\":6000,\"fps10\":287,\"frames\":172,\"qr_seen\":true,\"rx\":1,\"bad\":0}": "2856",
        }
        self.assertEqual(P.crc16_hex(b""), "ffff")
        for body, expect in vectors.items():
            h = P.crc16_hex(body)
            self.assertEqual(h, expect, body)
            self.assertEqual(len(h), 4)
            self.assertTrue(all(c in "0123456789abcdef" for c in h))
            self.assertEqual(int(h, 16), P.crc16_ccitt_false(body))


class DumpsTest(unittest.TestCase):
    def test_compact_basic(self):
        self.assertEqual(P.dumps_compact({"a": 1, "b": "x"}), "{\"a\":1,\"b\":\"x\"}")
        self.assertEqual(P.dumps_compact([1, 2, {"k": None}]), "[1,2,{\"k\":null}]")
        self.assertEqual(P.dumps_compact({"t": True, "f": False}), "{\"t\":true,\"f\":false}")

    def test_escapes(self):
        self.assertEqual(P.dumps_compact("a\"b\\c\n\r\t"), "\"a\\\"b\\\\c\\n\\r\\t\"")
        self.assertEqual(P.dumps_compact("\x01"), "\"\\u0001\"")

    def test_non_ascii_escaped(self):
        s = P.dumps_compact({"qr": "公园A-01", "emoji": "\U0001F600"})
        self.assertTrue(all(ord(c) < 128 for c in s))
        import json
        self.assertEqual(json.loads(s), {"qr": "公园A-01", "emoji": "\U0001F600"})
        self.assertIn("\\u516c\\u56ed", s)

    def test_floats_and_nan(self):
        self.assertEqual(P.dumps_compact(1.5), "1.5")
        self.assertEqual(P.dumps_compact(2.0), "2.0")
        self.assertEqual(P.dumps_compact(float("nan")), "null")
        self.assertEqual(P.dumps_compact(float("inf")), "null")


class EncodeParseTest(unittest.TestCase):
    def test_roundtrip_hello(self):
        line = P.encode_frame(0, "HELLO", {"fw": "k230-park", "ver": "1.0.0"})
        self.assertTrue(line.endswith("\n"))
        self.assertTrue(line.startswith("KV1|0|HELLO|{\"fw\":\"k230-park\",\"ver\":\"1.0.0\"}|"))
        parsed = P.parse_line(line)
        self.assertEqual(parsed["seq"], 0)
        self.assertEqual(parsed["type"], "HELLO")
        self.assertEqual(parsed["data"], {"fw": "k230-park", "ver": "1.0.0"})

    def test_structure_exactly_five_parts(self):
        line = P.encode_frame(42, "VISION", {"qr": "PARK-A01", "zone": "rose-garden", "conf": 100, "ts": 5120}).strip()
        parts = line.split("|")
        self.assertEqual(len(parts), 5)
        self.assertEqual(parts[0], "KV1")
        self.assertEqual(parts[1], "42")
        self.assertEqual(parts[2], "VISION")
        self.assertEqual(len(parts[4]), 4)

    def test_crc_range_excludes_magic(self):
        line = P.encode_frame(1, "PING", {"ts": 0}).strip()
        self.assertEqual(line, "KV1|1|PING|{\"ts\":0}|" + P.crc16_hex("1|PING|{\"ts\":0}"))

    def test_pipe_inside_json_string(self):
        line = P.encode_frame(7, "VISION", {"qr": "A|B|C", "zone": None})
        parsed = P.parse_line(line)
        self.assertEqual(parsed["data"]["qr"], "A|B|C")

    def test_parse_accepts_bytes_and_crlf(self):
        line = P.encode_frame(3, "ACK", {"seq": 9})
        self.assertIsNotNone(P.parse_line(line.encode()))
        self.assertIsNotNone(P.parse_line(line.rstrip("\n") + "\r\n"))

    def test_rejects_bad_crc(self):
        line = P.encode_frame(1, "PING", {"ts": 0}).strip()
        bad = line[:-1] + ("0" if line[-1] != "0" else "1")
        self.assertIsNone(P.parse_line(bad))

    def test_rejects_tampered_payload(self):
        line = P.encode_frame(1, "CMD", {"cmd": "ping"}).strip()
        tampered = line.replace("ping", "pong")
        self.assertIsNone(P.parse_line(tampered))

    def test_rejects_bad_type(self):
        self.assertIsNone(P.encode_frame(1, "ping", {"ts": 0}))
        self.assertIsNone(P.encode_frame(1, "PINGX_TOOLONG", {"ts": 0}))
        self.assertIsNone(P.encode_frame(1, "", {"ts": 0}))
        self.assertIsNone(P.encode_frame(1, "PI|NG", {"ts": 0}))

    def test_rejects_bad_seq(self):
        self.assertIsNone(P.encode_frame(-1, "PING", {"ts": 0}))
        self.assertIsNone(P.encode_frame(P.MAX_SEQ + 1, "PING", {"ts": 0}))
        self.assertIsNone(P.encode_frame("1", "PING", {"ts": 0}))

    def test_rejects_non_object_payload(self):
        for raw in ("[1,2]", "\"x\"", "123", "null", "{}extra", " { }"):
            line = "KV1|1|PING|%s|%s\n" % (raw, P.crc16_hex("1|PING|" + raw))
            self.assertIsNone(P.parse_line(line), raw)

    def test_rejects_invalid_json_even_with_good_crc(self):
        raw = "{bad}"
        line = "KV1|1|PING|%s|%s\n" % (raw, P.crc16_hex("1|PING|" + raw))
        self.assertIsNone(P.parse_line(line))

    def test_rejects_garbage(self):
        self.assertIsNone(P.parse_line(""))
        self.assertIsNone(P.parse_line("hello"))
        self.assertIsNone(P.parse_line("KV1|"))
        self.assertIsNone(P.parse_line("AT+READY\r\n"))
        self.assertIsNone(P.parse_line(None))
        self.assertIsNone(P.parse_line(b"\xff\xfe\n"))

    def test_rejects_uppercase_or_short_crc(self):
        body = "1|PING|{\"ts\":0}"
        h = P.crc16_hex(body)
        self.assertIsNone(P.parse_line("KV1|1|PING|{\"ts\":0}|%s\n" % h.upper()))
        self.assertIsNone(P.parse_line("KV1|1|PING|{\"ts\":0}|%s\n" % h[:3]))

    def test_oversize_encode_returns_none(self):
        big = {"qr": "A" * 440}
        self.assertIsNone(P.encode_frame(1, "VISION", big))
        # 刚好不超长的应可编码
        small = {"qr": "A" * 380}
        ok = P.encode_frame(1, "VISION", small)
        self.assertIsNotNone(ok)
        self.assertLessEqual(len(ok), P.MAX_FRAME)

    def test_decoded_json_size_cap_enforced(self):
        raw = "{\"a\":\"" + "B" * (P.MAX_JSON_CHARS - 7) + "\"}"
        self.assertEqual(len(raw), P.MAX_JSON_CHARS + 1)
        line = "KV1|1|PING|%s|%s\n" % (raw, P.crc16_hex("1|PING|" + raw))
        self.assertIsNone(P.parse_line(line))

    def test_utf8_qr_roundtrip_via_escapes(self):
        line = P.encode_frame(5, "VISION", {"qr": "莲花码头", "zone": "lake-pier", "conf": 100, "ts": 1})
        self.assertTrue(all(ord(c) < 128 for c in line))
        self.assertEqual(P.parse_line(line)["data"]["qr"], "莲花码头")

    def test_assist_any_prefix_is_not_a_frame(self):
        line = P.encode_frame(9, "HEARTBEAT", {"uptime": 1000, "fps10": 300, "frames": 30, "qr_seen": False, "rx": 0, "bad": 0})
        for i in range(1, len(line) - 1):
            self.assertIsNone(P.parse_line(line[:i]))
        # 末字节是 \n：去掉换行后仍是完整帧（parse_line 容忍无换行输入）
        self.assertIsNotNone(P.parse_line(line[:-1]))
        self.assertIsNotNone(P.parse_line(line))


class LineReaderTest(unittest.TestCase):
    def test_byte_by_byte(self):
        r = P.LineReader()
        line = P.encode_frame(2, "CMD", {"cmd": "ping", "ts": 5})
        got = []
        for b in line.encode():
            got.extend(r.feed(bytes([b])))
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0].rstrip(b"\n"), line.rstrip("\n").encode())

    def test_multiple_lines_and_noise(self):
        r = P.LineReader()
        a = P.encode_frame(1, "ACK", {"seq": 2})
        b = "garbage-line\n"
        c = P.encode_frame(3, "CMD", {"cmd": "set_mode", "value": "idle"})
        lines = r.feed((b + a + b + c).encode())
        self.assertEqual(len(lines), 4)
        self.assertIsNone(P.parse_line(lines[0]))
        self.assertIsNotNone(P.parse_line(lines[1]))
        self.assertIsNone(P.parse_line(lines[2]))
        self.assertEqual(P.parse_line(lines[3])["data"]["value"], "idle")

    def test_overflow_drops_until_newline_then_resync(self):
        r = P.LineReader(max_len=32)
        good = P.encode_frame(1, "PING", {"ts": 0})
        chunk = ("A" * 100).encode() + b"\n" + good.encode()
        lines = r.feed(chunk)
        self.assertEqual(r.overflow_count, 1)
        self.assertFalse(r.overflowed)
        parsed = [P.parse_line(x) for x in lines]
        self.assertTrue(any(p is not None and p["type"] == "PING" for p in parsed))

    def test_empty_line_returned_and_ignored_by_parser(self):
        r = P.LineReader()
        lines = r.feed(b"\n" + P.encode_frame(1, "PING", {"ts": 0}).encode())
        self.assertEqual(lines[0], b"")
        self.assertIsNone(P.parse_line(lines[0]))
        self.assertIsNotNone(P.parse_line(lines[1]))

    def test_fuzz_random_bytes_never_raise(self):
        import random
        rnd = random.Random(20261226)
        for _ in range(300):
            blob = bytes([rnd.randrange(256) for _ in range(rnd.randrange(0, 80))])
            r = P.LineReader()
            for ln in r.feed(blob):
                P.parse_line(ln)


if __name__ == "__main__":
    unittest.main(verbosity=2)

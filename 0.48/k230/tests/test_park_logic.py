"""park_logic 单元测试：python3 0.48/k230/tests/test_park_logic.py"""
import os
import sys
import json
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
if APP not in sys.path:
    sys.path.insert(0, APP)

import park_proto as P  # noqa: E402
import park_logic as L  # noqa: E402


def frames(lines):
    return [P.parse_line(x) for x in lines]


class ConfigTest(unittest.TestCase):
    def test_defaults(self):
        cfg = L.load_config(None)
        self.assertEqual(cfg["board"], "generic-canmv-k230")
        self.assertEqual(cfg["heartbeat_ms"], 1000)
        self.assertEqual(cfg["vision"]["stable_frames"], 3)
        self.assertEqual(cfg["vision"]["absent_ms"], 1500)
        self.assertEqual(cfg["zone_map"], {})
        self.assertEqual(L.FW_NAME, "k230-park")
        self.assertEqual(L.FW_VERSION, "1.0.0")

    def test_missing_file_returns_defaults(self):
        cfg = L.load_config("/nonexistent/park_config.json")
        self.assertEqual(cfg["board"], "generic-canmv-k230")

    def test_example_config_loads_and_merges(self):
        path = os.path.join(APP, "park_config.example.json")
        cfg = L.load_config(path)
        self.assertEqual(cfg["board"], "generic-canmv-k230")
        self.assertEqual(cfg["zone_map"]["PARK-A01"], "rose-garden")
        self.assertIsNone(cfg["board_overrides"]["uart"]["tx_pin"])
        # 未在文件里写的键仍取默认值
        self.assertEqual(cfg["ack_delay_ms"], 100)
        self.assertEqual(cfg["max_qr_chars"], 256)
        # 不污染 DEFAULT_CONFIG，也不污染默认加载结果
        self.assertEqual(L.DEFAULT_CONFIG["zone_map"], {})
        self.assertEqual(L.load_config(None)["zone_map"], {})

    def test_invalid_json_returns_defaults(self):
        fd, p = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        try:
            with open(p, "w") as f:
                f.write("{not json")
            cfg = L.load_config(p)
            self.assertEqual(cfg["board"], "generic-canmv-k230")
        finally:
            os.remove(p)

    def test_partial_override_deep_merge(self):
        fd, p = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        try:
            with open(p, "w") as f:
                f.write(json.dumps({"vision": {"stable_frames": 5}, "heartbeat_ms": 500}))
            cfg = L.load_config(p)
            self.assertEqual(cfg["vision"]["stable_frames"], 5)
            self.assertEqual(cfg["vision"]["absent_ms"], 1500)
            self.assertEqual(cfg["heartbeat_ms"], 500)
        finally:
            os.remove(p)


class ZoneTest(unittest.TestCase):
    EXACT = {"PARK-A01": "rose-garden", "PARK-B02": "lake-pier"}
    PREFIX = {"PARK-C": "children-playground", "PARK-C1": "carousel"}

    def test_exact_first(self):
        self.assertEqual(L.map_zone("PARK-A01", self.EXACT, self.PREFIX), "rose-garden")

    def test_prefix_longest_wins(self):
        self.assertEqual(L.map_zone("PARK-C10", self.EXACT, self.PREFIX), "carousel")
        self.assertEqual(L.map_zone("PARK-C99", self.EXACT, self.PREFIX), "children-playground")

    def test_exact_beats_prefix(self):
        self.assertEqual(L.map_zone("PARK-C", self.EXACT, {"PARK": "wrong"}), "wrong")
        self.assertEqual(L.map_zone("PARK-C", {"PARK-C": "exact"}, {"PARK-C": "prefix"}), "exact")

    def test_unmapped_and_empty(self):
        self.assertIsNone(L.map_zone("UNKNOWN", self.EXACT, self.PREFIX))
        self.assertIsNone(L.map_zone("", self.EXACT, self.PREFIX))
        self.assertIsNone(L.map_zone(None, self.EXACT, self.PREFIX))
        self.assertIsNone(L.map_zone("PARK-A01", None, None))


class DebounceTest(unittest.TestCase):
    def test_requires_stable_frames(self):
        d = L.VisionDebouncer(3, 1500)
        self.assertIsNone(d.update("A", 0))
        self.assertIsNone(d.update("A", 30))
        self.assertEqual(d.update("A", 60), {"qr": "A"})
        self.assertTrue(d.qr_seen())

    def test_different_payload_resets_streak(self):
        d = L.VisionDebouncer(3, 1500)
        d.update("A", 0)
        d.update("A", 30)
        self.assertIsNone(d.update("B", 60))
        self.assertIsNone(d.update("B", 90))
        self.assertEqual(d.update("B", 120), {"qr": "B"})

    def test_same_payload_not_repeated_while_present(self):
        d = L.VisionDebouncer(3, 1500)
        for i in range(3):
            d.update("A", i * 30)
        for i in range(3, 200):
            self.assertIsNone(d.update("A", i * 30))

    def test_absent_shorter_than_threshold_keeps_dedupe(self):
        d = L.VisionDebouncer(3, 1500)
        d.update("A", 0); d.update("A", 30); d.update("A", 60)
        for i in range(20):
            self.assertIsNone(d.update(None, 100 + i * 30))  # 到 670ms < 1500
        self.assertIsNone(d.update("A", 800))
        self.assertIsNone(d.update("A", 830))
        self.assertIsNone(d.update("A", 860))  # 仍视为同一个 A 持续存在
        self.assertEqual(d.last_reported(), "A")

    def test_absent_enough_allows_report_after_restabilise(self):
        d = L.VisionDebouncer(3, 1500)
        d.update("A", 0); d.update("A", 30); d.update("A", 60)
        self.assertIsNone(d.update(None, 100))
        self.assertIsNone(d.update(None, 1700))  # 1600ms 无码 → 清空
        self.assertFalse(d.qr_seen())
        self.assertIsNone(d.update("A", 1730))
        self.assertIsNone(d.update("A", 1760))
        self.assertEqual(d.update("A", 1790), {"qr": "A"})

    def test_absence_timer_restarts_if_seen_again(self):
        d = L.VisionDebouncer(3, 1500)
        d.update("A", 0); d.update("A", 30); d.update("A", 60)
        d.update(None, 100)
        d.update("A", 500)  # 回来 → absent_since 清空
        self.assertIsNone(d.update(None, 600))
        self.assertIsNone(d.update(None, 2000))  # 自 600 起 1400 < 1500
        # 再等一帧到 2100 才满 1500ms 清空
        self.assertIsNone(d.update(None, 2100))

    def test_different_payload_reported_immediately_after_stable(self):
        d = L.VisionDebouncer(2, 1500)
        d.update("A", 0)
        self.assertEqual(d.update("A", 30), {"qr": "A"})
        d.update("B", 60)
        self.assertEqual(d.update("B", 90), {"qr": "B"})

    def test_stable_frames_one(self):
        d = L.VisionDebouncer(1, 1500)
        self.assertEqual(d.update("Z", 0), {"qr": "Z"})
        self.assertIsNone(d.update("Z", 10))


class BrainHelloTest(unittest.TestCase):
    def test_start_emits_hello_with_hardware_status(self):
        b = L.ParkBrain(None, start_ms=1000)
        out = b.start(1000, camera="ok", lcd="off", uart="no-pins")
        self.assertEqual(len(out), 1)
        f = P.parse_line(out[0])
        self.assertEqual(f["type"], "HELLO")
        self.assertEqual(f["seq"], 0)
        self.assertEqual(f["data"], {"fw": "k230-park", "ver": "1.0.0", "camera": "ok", "lcd": "off", "uart": "no-pins"})

    def test_hello_retry_every_2s_up_to_5_without_ack(self):
        b = L.ParkBrain({"hello_interval_ms": 2000, "hello_max": 5}, start_ms=0)
        all_lines = []
        all_lines += b.start(0)
        for t in range(0, 30001, 100):
            all_lines += b.tick(t)
        hellos = [x for x in frames(all_lines) if x and x["type"] == "HELLO"]
        self.assertEqual(len(hellos), 5)
        # 心跳与 HELLO 共用单调 seq，因此 HELLO 的 seq 递增但不连续
        seqs = [h["seq"] for h in hellos]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(len(set(seqs)), 5)
        self.assertEqual(seqs[0], 0)
        self.assertEqual(b.hello_sent, 5)
        all_types = [x["type"] for x in frames(all_lines) if x]
        self.assertEqual(all_types.count("HEARTBEAT"), 30)  # 0..30000ms 每 1000ms 一次
        self.assertFalse(b.acked)

    def test_ack_stops_hello_and_marks_acked(self):
        b = L.ParkBrain({"hello_interval_ms": 1000, "hello_max": 5}, start_ms=0)
        b.start(0)
        ack = P.encode_frame(0, "ACK", {"seq": 0})
        self.assertEqual(b.on_rx(ack, 300), [])
        self.assertTrue(b.acked)
        self.assertEqual(b.rx, 1)
        out = []
        for t in range(1000, 6001, 500):
            out += b.tick(t)
        self.assertEqual([f for f in frames(out) if f["type"] == "HELLO"], [])


class BrainHeartbeatTest(unittest.TestCase):
    def test_heartbeat_period_and_fields(self):
        b = L.ParkBrain({"heartbeat_ms": 1000}, start_ms=1000)
        b.start(1000)
        out = b.tick(1500)
        self.assertEqual([f for f in frames(out) if f["type"] == "HEARTBEAT"], [])
        out = b.tick(2000)
        hbs = [f for f in frames(out) if f["type"] == "HEARTBEAT"]
        self.assertEqual(len(hbs), 1)
        d = hbs[0]["data"]
        self.assertEqual(d["uptime"], 1000)
        self.assertEqual(d["frames"], 0)
        self.assertEqual(d["fps10"], 0)
        self.assertFalse(d["qr_seen"])
        self.assertEqual(d["rx"], 0)
        self.assertEqual(d["bad"], 0)
        self.assertEqual(d["mode"], "qr")

    def test_set_heartbeat_clamped(self):
        b = L.ParkBrain(None)
        b.start(0)
        b.on_rx(P.encode_frame(1, "CMD", {"cmd": "set_heartbeat", "ms": 50}), 10)
        self.assertEqual(b.heartbeat_ms, 200)
        b.on_rx(P.encode_frame(2, "CMD", {"cmd": "set_heartbeat", "ms": 999999}), 20)
        self.assertEqual(b.heartbeat_ms, 10000)
        b.on_rx(P.encode_frame(3, "CMD", {"cmd": "set_heartbeat", "ms": 500}), 30)
        self.assertEqual(b.heartbeat_ms, 500)
        b.on_rx(P.encode_frame(4, "CMD", {"cmd": "set_heartbeat", "ms": "abc"}), 40)
        self.assertEqual(b.heartbeat_ms, 500)

    def test_fps10_counts_recent_frames(self):
        b = L.ParkBrain({"heartbeat_ms": 1000}, start_ms=0)
        b.start(0)
        t = 100
        while t < 1100:
            b.on_image(None, t)
            t += 100  # 10 帧/秒
        data = P.parse_line(b._emit("HEARTBEAT", b._heartbeat_obj(1100), 1100))["data"]
        self.assertEqual(data["frames"], 10)
        self.assertEqual(data["fps10"], 100)


class BrainVisionTest(unittest.TestCase):
    def brain(self, **cfg):
        c = {"vision": {"stable_frames": 3, "absent_ms": 1500}, "zone_map": {"PARK-A01": "rose-garden"}, "zone_prefix": {"PARK-C": "playground"}}
        c.update(cfg)
        b = L.ParkBrain(c, start_ms=0)
        b.start(0)
        return b

    def test_vision_reported_once_after_stable(self):
        b = self.brain()
        self.assertIsNone(b.on_image("PARK-A01", 100))
        self.assertIsNone(b.on_image("PARK-A01", 130))
        line = b.on_image("PARK-A01", 160)
        self.assertIsNotNone(line)
        f = P.parse_line(line)
        self.assertEqual(f["type"], "VISION")
        self.assertEqual(f["data"], {"qr": "PARK-A01", "zone": "rose-garden", "conf": 100, "ts": 160})
        self.assertEqual(b.frames, 3)
        for t in range(200, 1000, 30):
            self.assertIsNone(b.on_image("PARK-A01", t))

    def test_seq_monotonic_across_frames(self):
        b = self.brain()
        lines = []
        lines += b.start(0)  # 重复 start 只验证 seq 递增性质
        for i in range(3):
            x = b.on_image("PARK-A01", 100 + i * 30)
            if x:
                lines.append(x)
        hb = b.tick(1000)
        seqs = [P.parse_line(x)["seq"] for x in lines + hb]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(len(set(seqs)), len(seqs))

    def test_prefix_zone_and_unknown_zone_none(self):
        b = self.brain()
        for i in range(2):
            b.on_image("PARK-C07", 100 + i * 30)
        f = P.parse_line(b.on_image("PARK-C07", 160))
        self.assertEqual(f["data"]["zone"], "playground")
        for i in range(2):
            b.on_image("XYZ", 200 + i * 30)
        f = P.parse_line(b.on_image("XYZ", 260))
        self.assertIsNone(f["data"]["zone"])

    def test_conf_clamped(self):
        b = self.brain()
        for i in range(2):
            b.on_image("Q", 100 + i * 30)
        f = P.parse_line(b.on_image("Q", 160, conf=250))
        self.assertEqual(f["data"]["conf"], 100)

    def test_truncation_and_cap(self):
        b = self.brain(max_qr_chars=16)
        long_qr = "L" * 100
        for i in range(2):
            b.on_image(long_qr, 100 + i * 30)
        line = b.on_image(long_qr, 160)
        self.assertIsNotNone(line)
        f = P.parse_line(line)
        self.assertEqual(f["data"]["qr"], "L" * 16)
        self.assertTrue(f["data"]["trunc"])

    def test_no_trunc_flag_for_normal(self):
        b = self.brain()
        for i in range(2):
            b.on_image("SHORT", 100 + i * 30)
        f = P.parse_line(b.on_image("SHORT", 160))
        self.assertNotIn("trunc", f["data"])

    def test_absent_then_reappear_reports_again(self):
        b = self.brain()
        for i in range(3):
            b.on_image("PARK-A01", 100 + i * 30)
        self.assertIsNone(b.on_image(None, 200))
        self.assertIsNone(b.on_image(None, 1800))  # 1600ms 清空
        self.assertIsNone(b.on_image("PARK-A01", 1830))
        self.assertIsNone(b.on_image("PARK-A01", 1860))
        self.assertIsNotNone(b.on_image("PARK-A01", 1890))

    def test_idle_mode_ignores_frames_and_resumes(self):
        b = self.brain()
        b.start(0)
        out = b.on_rx(P.encode_frame(1, "CMD", {"cmd": "set_mode", "value": "idle"}), 10)
        self.assertEqual(out, [])
        self.assertEqual(b.mode, "idle")
        for i in range(10):
            self.assertIsNone(b.on_image("PARK-A01", 100 + i * 30))
        self.assertEqual(b.frames, 0)
        b.tick(110)[0:0]
        # idle 下仍发 HEARTBEAT
        hbs = [P.parse_line(x) for x in b.tick(1000)]
        self.assertTrue(any(h and h["type"] == "HEARTBEAT" for h in hbs))
        hb = [h for h in hbs if h and h["type"] == "HEARTBEAT"][0]
        self.assertEqual(hb["data"]["mode"], "idle")
        # 恢复 qr 后需重新去抖
        b.on_rx(P.encode_frame(2, "CMD", {"cmd": "set_mode", "value": "qr"}), 1010)
        self.assertIsNone(b.on_image("PARK-A01", 1100))
        self.assertIsNone(b.on_image("PARK-A01", 1130))
        self.assertIsNotNone(b.on_image("PARK-A01", 1160))


class BrainCommandTest(unittest.TestCase):
    def cmd(self, seq, obj):
        return P.encode_frame(seq, "CMD", obj)

    def test_ping_replies_pong_immediately_and_acks_later(self):
        b = L.ParkBrain({"ack_delay_ms": 100}, start_ms=0)
        b.start(0)
        out = b.on_rx(self.cmd(7, {"cmd": "ping", "ts": 1766760000000}), 1000)
        self.assertEqual(len(out), 1)
        pong = P.parse_line(out[0])
        self.assertEqual(pong["type"], "PONG")
        self.assertEqual(pong["data"], {"ts": 1766760000000})
        self.assertEqual(pong["seq"], 1)
        # ACK 未到期不发
        self.assertEqual([x for x in b.tick(1050) if P.parse_line(x)["type"] == "ACK"], [])
        t_out = b.tick(1100)
        acks = [P.parse_line(x) for x in t_out if P.parse_line(x)["type"] == "ACK"]
        self.assertEqual(len(acks), 1)
        self.assertEqual(acks[0]["data"], {"seq": 7})
        # 只发一次
        self.assertEqual([x for x in b.tick(1300) if P.parse_line(x)["type"] == "ACK"], [])

    def test_multiple_cmds_merged_into_one_ack_latest_seq(self):
        b = L.ParkBrain({"ack_delay_ms": 100}, start_ms=0)
        b.start(0)
        b.on_rx(self.cmd(1, {"cmd": "set_mode", "value": "idle"}), 1000)
        b.on_rx(self.cmd(2, {"cmd": "unknown_future"}), 1030)
        b.on_rx(self.cmd(3, {"cmd": "ping", "ts": 5}), 1060)
        acks = [P.parse_line(x) for x in b.tick(1100) if P.parse_line(x)["type"] == "ACK"]
        self.assertEqual(len(acks), 1)
        self.assertEqual(acks[0]["data"], {"seq": 3})
        acks2 = [x for x in b.tick(1400) if P.parse_line(x)["type"] == "ACK" and P.parse_line(x)["data"].get("ack_marker") != "ignore"]
        # 1400 时若满 1s 会发 HEARTBEAT，但不应有新的 ACK
        self.assertEqual([a for a in acks2 if a["seq"] in (1, 2, 3, 4) and a["type"] == "ACK" and a["data"] == {"seq": 3}], [])

    def test_unknown_cmd_still_acked(self):
        b = L.ParkBrain({"ack_delay_ms": 0}, start_ms=0)
        b.start(0)
        out = b.on_rx(self.cmd(9, {"cmd": "bogus"}), 500)
        self.assertEqual(out, [])
        acks = [P.parse_line(x) for x in b.tick(500) if P.parse_line(x)["type"] == "ACK"]
        self.assertEqual(len(acks), 1)
        self.assertEqual(acks[0]["data"], {"seq": 9})

    def test_bad_lines_increment_bad_and_ignored(self):
        b = L.ParkBrain(None)
        b.start(0)
        self.assertEqual(b.on_rx("garbage\n", 10), [])
        self.assertEqual(b.on_rx("KV1|1|PING|{}|0000\n", 20), [])
        self.assertEqual(b.on_rx(b"\xff\xfe", 30), [])
        self.assertEqual(b.bad, 3)
        self.assertEqual(b.rx, 0)
        # 后续合法帧不受影响
        out = b.on_rx(self.cmd(5, {"cmd": "ping", "ts": 42}), 40)
        self.assertEqual(P.parse_line(out[0])["data"], {"ts": 42})
        self.assertEqual(b.rx, 1)

    def test_ack_from_esp32_counts_rx_not_bad(self):
        b = L.ParkBrain(None)
        b.on_rx(P.encode_frame(0, "ACK", {"seq": 0}), 10)
        self.assertEqual(b.rx, 1)
        self.assertEqual(b.bad, 0)

    def test_non_cmd_frame_ignored_but_counted(self):
        b = L.ParkBrain(None)
        out = b.on_rx(P.encode_frame(0, "VISION", {"qr": "X"}), 10)
        self.assertEqual(out, [])
        self.assertEqual(b.rx, 1)
        self.assertEqual(b.mode, "qr")

    def test_ping_missing_ts_defaults_zero(self):
        b = L.ParkBrain(None)
        out = b.on_rx(self.cmd(1, {"cmd": "ping"}), 10)
        self.assertEqual(P.parse_line(out[0])["data"], {"ts": 0})


if __name__ == "__main__":
    unittest.main(verbosity=2)

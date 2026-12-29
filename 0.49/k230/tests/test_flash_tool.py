"""打包/部署/回滚工具的纯本机测试：用临时目录充当“已挂载的 K230 卷”，不接触真设备。"""
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TOOLS = os.path.join(ROOT, "tools")


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(TOOLS, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


pack = load("k230_pack")
flash_mod = load("k230_deploy")


class PackTest(unittest.TestCase):
    def test_build_layout_manifest_and_zip(self):
        with tempfile.TemporaryDirectory() as out:
            r = pack.build(out)
            stage = r["stage"]
            names = sorted(os.listdir(stage))
            self.assertEqual(names, ["app", "main.py", "manifest.json", "park_config.json"])
            self.assertEqual(sorted(os.listdir(os.path.join(stage, "app"))),
                             ["board_profiles.py", "park_logic.py", "park_proto.py"])
            man = r["manifest"]
            self.assertEqual(man["version"], "1.0.0")
            for rel, meta in man["files"].items():
                self.assertEqual(pack.sha256_file(os.path.join(stage, rel)), meta["sha256"])
                self.assertGreater(meta["size"], 0)
            cfg = json.load(open(os.path.join(stage, "park_config.json"), encoding="utf-8"))
            self.assertIsNone(cfg["board_overrides"]["uart"]["tx_pin"])
            self.assertIsNone(cfg["board_overrides"]["uart"]["rx_pin"])
            with zipfile.ZipFile(r["zip"]) as z:
                zn = sorted(z.namelist())
                self.assertEqual(zn, sorted(["k230-sdcard/" + x for x in list(man["files"].keys()) + ["manifest.json"]]))
            # 包内 main.py 与源码一致（不是旧缓存）
            self.assertEqual(open(os.path.join(stage, "main.py"), encoding="utf-8").read(),
                             open(os.path.join(ROOT, "app", "main.py"), encoding="utf-8").read())


class FlashTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = self.tmp.name
        self.out = os.path.join(base, "dist")
        self.zip = pack.build(self.out)["zip"]
        self.target = os.path.join(base, "fake-sdcard")
        os.makedirs(self.target)

    def tearDown(self):
        self.tmp.cleanup()

    def test_clean_deploy_verifies_all_and_writes_marker(self):
        rep = flash_mod.flash(self.zip, self.target)
        self.assertEqual(len(rep["verified"]), 5)
        self.assertIsNone(rep["backup_dir"])
        man = json.load(open(os.path.join(self.target, flash_mod.MARKER), encoding="utf-8"))
        self.assertEqual(man["version"], "1.0.0")
        self.assertEqual(len(man["files"]), 5)
        for rel, sha in man["files"].items():
            self.assertEqual(pack.sha256_file(os.path.join(self.target, rel)), sha)

    def test_dry_run_writes_nothing(self):
        rep = flash_mod.flash(self.zip, self.target, dry_run=True)
        self.assertEqual(os.listdir(self.target), [])
        self.assertEqual(rep["would_backup"], [])

    def test_redeploy_backs_up_and_rollback_restores(self):
        flash_mod.flash(self.zip, self.target)
        cfg = os.path.join(self.target, "park_config.json")
        with open(cfg, encoding="utf-8") as f:
            orig = f.read()
        user_cfg = orig.replace('"tx_pin": null', '"tx_pin": 11').replace('"rx_pin": null', '"rx_pin": 12')
        with open(cfg, "w", encoding="utf-8") as f:
            f.write(user_cfg)
        rep = flash_mod.flash(self.zip, self.target, now="20261226-000000")
        self.assertEqual(rep["restored"], 5)
        self.assertTrue(rep["backup_dir"].endswith(os.path.join(".k230-backup", "20261226-000000")))
        # 重新部署把示例配置覆盖回去
        self.assertEqual(open(cfg, encoding="utf-8").read(), orig)
        # 回滚恢复用户配置
        restored = flash_mod.rollback(self.target, rep["backup_dir"])
        self.assertEqual(len(restored), 5)
        self.assertEqual(open(cfg, encoding="utf-8").read(), user_cfg)

    def test_second_deploy_without_changes_does_not_need_force(self):
        flash_mod.flash(self.zip, self.target)
        rep = flash_mod.flash(self.zip, self.target, now="t2")
        self.assertEqual(len(rep["verified"]), 5)

    def test_refuses_foreign_directory_without_force(self):
        with open(os.path.join(self.target, "important.txt"), "w") as f:
            f.write("keep")
        with self.assertRaises(ValueError):
            flash_mod.flash(self.zip, self.target)
        self.assertEqual(os.listdir(self.target), ["important.txt"])
        rep = flash_mod.flash(self.zip, self.target, force=True)
        self.assertEqual(len(rep["verified"]), 5)
        self.assertEqual(open(os.path.join(self.target, "important.txt")).read(), "keep")

    def test_tampered_bundle_is_rejected(self):
        bad = os.path.join(self.out, "bad.zip")
        with zipfile.ZipFile(self.zip) as zin, zipfile.ZipFile(bad, "w") as zout:
            for it in zin.infolist():
                data = zin.read(it.filename)
                if it.filename.endswith("app/park_logic.py"):
                    data += b"\n# tampered\n"
                zout.writestr(it, data)
        with self.assertRaises(ValueError):
            flash_mod.flash(bad, self.target)
        self.assertEqual(os.listdir(self.target), [])

    def test_unsafe_paths_rejected(self):
        for n in ("../evil.py", "/abs.py", "k230-sdcard/../../evil", "C:/x.py", "k230-sdcard/"):
            with self.assertRaises(ValueError):
                flash_mod._safe_rel(n)
        self.assertEqual(flash_mod._safe_rel("k230-sdcard/app/park_logic.py"), "app/park_logic.py")

    def test_cli_no_device_returns_3(self):
        empty = os.path.join(self.tmp.name, "empty-volumes")
        os.makedirs(empty)
        old = flash_mod.CANDIDATES
        flash_mod.CANDIDATES = [os.path.join(empty, "nope")]
        try:
            err = io.StringIO()
            olderr, sys.stderr = sys.stderr, err
            try:
                code = flash_mod.main(["--bundle", self.zip, "--scan-root", empty])
            finally:
                sys.stderr = olderr
        finally:
            flash_mod.CANDIDATES = old
        self.assertEqual(code, flash_mod.EXIT_NO_DEVICE)
        self.assertIn("NO_K230_VOLUME", err.getvalue())

    def test_cli_dry_run_against_fake_mount(self):
        code = flash_mod.main(["--bundle", self.zip, "--target", self.target, "--dry-run"])
        self.assertEqual(code, 0)
        self.assertEqual(os.listdir(self.target), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)

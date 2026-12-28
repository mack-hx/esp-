#!/usr/bin/env python3
"""把 K230 端源码打成交付包（dist/k230-sdcard/ + zip）。不接触任何设备。

包内布局（对应 CanMV 固件的 /sdcard）：
  main.py  app/park_proto.py  app/park_logic.py  app/board_profiles.py  park_config.json
park_config.json 由 park_config.example.json 复制而来，UART 引脚保持 null（安全默认）。
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")
DIST = os.path.join(ROOT, "dist")
sys.path.insert(0, APP)
from park_logic import FW_NAME, FW_VERSION  # noqa: E402

# (源文件, 包内相对路径)
FILES = [
    (os.path.join("app", "main.py"), "main.py"),
    (os.path.join("app", "park_proto.py"), "app/park_proto.py"),
    (os.path.join("app", "park_logic.py"), "app/park_logic.py"),
    (os.path.join("app", "board_profiles.py"), "app/board_profiles.py"),
    (os.path.join("app", "park_config.example.json"), "park_config.json"),
]


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def build(out_dir=DIST):
    """生成 stage 目录与 zip，返回 {'stage','zip','manifest'}。"""
    stage = os.path.join(out_dir, "k230-sdcard")
    zpath = os.path.join(out_dir, "k230-sdcard.zip")
    os.makedirs(out_dir, exist_ok=True)
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    files = {}
    for src_rel, dst_rel in FILES:
        src = os.path.join(ROOT, src_rel)
        if not os.path.isfile(src):
            raise FileNotFoundError(src)
        dst = os.path.join(stage, dst_rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(src, dst)
        files[dst_rel] = {"sha256": sha256_file(dst), "size": os.path.getsize(dst)}
    manifest = {
        "name": FW_NAME,
        "version": FW_VERSION,
        "files": files,
        "board_profile": "unverified",
        "note": "uart tx_pin/rx_pin 默认 null；烧录前按实板改 park_config.json；部署后也可直接编辑目标卷 park_config.json（重新部署会备份旧文件）",
    }
    mpath = os.path.join(stage, "manifest.json")
    with open(mpath, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for rel in sorted(list(files.keys()) + ["manifest.json"]):
            z.write(os.path.join(stage, rel), "k230-sdcard/" + rel)
    return {"stage": stage, "zip": zpath, "manifest": manifest}


def main(argv=None):
    ap = argparse.ArgumentParser(description="打包 K230 智能公园固件文件")
    ap.add_argument("--out", default=DIST)
    args = ap.parse_args(argv)
    r = build(args.out)
    print("stage:", r["stage"])
    print("zip:  ", r["zip"], os.path.getsize(r["zip"]), "bytes")
    for rel, meta in sorted(r["manifest"]["files"].items()):
        print("  %-34s %7d  %s" % (rel, meta["size"], meta["sha256"][:16]))
    return 0


if __name__ == "__main__":
    sys.exit(main())

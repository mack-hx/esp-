#!/usr/bin/env python3
"""k230_deploy — 把 k230-sdcard.zip 部署到已挂载的 K230 CanMV 文件系统（/sdcard），并校验/备份/可回滚。

命名避开嘉楠官方 USB 烧录 CLI `k230_flash`（本工具不刷固件镜像）。

能力边界（如实）：
  - 本工具只做「挂载卷文件部署 + sha256 复核」，不是 USB 烧录器，不刷 K230 固件镜像，不涉及 USB 线序。
  - K230 进入 CanMV 固件后以 USB 大容量存储 / CanMV IDE 文件传输方式暴露 /sdcard 的方式未经实机验证；
    未检测到挂载卷时退出码 3，并提示需要的实机信息。
  - 回滚：每次覆盖前把目标已有文件备份到 <target>/.k230-backup/<UTC 时间戳>/；--rollback 恢复。
"""
import argparse
import datetime
import hashlib
import json
import os
import shutil
import sys
import zipfile

CANDIDATES = ["/Volumes/CanMV", "/Volumes/CANMV", "/Volumes/K230", "/Volumes/K230_SDCARD"]
MARKER = ".k230-park-manifest.json"
BACKUP_DIR = ".k230-backup"
EXIT_NO_DEVICE = 3


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def detect_targets(candidates=None):
    return [p for p in (candidates or CANDIDATES) if os.path.isdir(p)]


def _safe_rel(name):
    rel = name[len("k230-sdcard/"):] if name.startswith("k230-sdcard/") else name
    rel = rel.replace("\\", "/")
    if (not rel or rel.startswith("/") or ".." in rel.split("/") or rel.split("/")[0] == ""
            or ":" in rel.split("/")[0]):
        raise ValueError("unsafe path in bundle: %r" % (name,))
    return rel


def read_bundle(zip_path):
    """校验 zip 内 manifest 与每个文件的 sha256，返回 {rel: bytes}。"""
    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()
        man_name = None
        for n in names:
            if n == "k230-sdcard/manifest.json" or n == "manifest.json":
                man_name = n
        if man_name is None:
            raise ValueError("bundle has no manifest.json")
        manifest = json.loads(z.read(man_name).decode("utf-8"))
        files = {}
        for rel, meta in manifest["files"].items():
            zn = "k230-sdcard/" + rel
            if zn not in names:
                raise ValueError("bundle missing %s" % rel)
            data = z.read(zn)
            if hashlib.sha256(data).hexdigest() != meta["sha256"]:
                raise ValueError("bundle sha256 mismatch: %s" % rel)
            _safe_rel(zn)
            files[rel] = data
        for need in ("main.py", "park_config.json", "app/park_logic.py", "app/park_proto.py", "app/board_profiles.py"):
            if need not in files:
                raise ValueError("bundle incomplete: missing %s" % need)
        return files, manifest


def _check_parent_links(target, rel):
    """rel 的中间目录若是指向卷外的符号链接则拒绝（叶文件名由调用方安全处理）。"""
    parts = rel.split("/")
    cur = target
    for part in parts[:-1]:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            raise ValueError("refusing symlinked directory in target: %s" % (rel,))


def _unlink_leaf_symlink(path):
    """叶路径是符号链接时只删除链接本身，绝不跟随写入。返回是否删了链接。"""
    if os.path.islink(path):
        os.unlink(path)
        return True
    return False


def _unique_dir(base):
    """同一秒内多次备份不复用目录：已存在则追加 -2/-3..."""
    if not os.path.exists(base):
        return base
    n = 2
    while os.path.exists("%s-%d" % (base, n)):
        n += 1
    return "%s-%d" % (base, n)


def flash(zip_path, target, dry_run=False, force=False, now=None):
    """部署并校验。返回报告 dict；目标不合法时抛 ValueError/RuntimeError。"""
    files, manifest = read_bundle(zip_path)
    if not os.path.isdir(target):
        raise ValueError("target is not a directory: %s" % target)
    existing = os.listdir(target)
    has_marker = MARKER in existing
    ours = [n for n in existing if n.startswith(".k230-backup") or n.startswith("._")]
    stranger = [n for n in existing if n not in ours and n != MARKER]
    if stranger and not has_marker and not force:
        raise ValueError("target has unrelated files and no %s marker; refusing without --force: %s"
                         % (MARKER, target))
    stamp = now or datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    for rel in sorted(files):
        _check_parent_links(target, rel)
    if os.path.islink(os.path.join(target, BACKUP_DIR)):
        raise ValueError("refusing symlinked backup dir in target")
    bdir = _unique_dir(os.path.join(target, BACKUP_DIR, stamp))

    # 试运行不写盘：只检查可写性并列出计划
    report = {"target": target, "dry_run": dry_run, "files": sorted(files.keys()),
              "backup_dir": None, "restored": 0, "verified": []}
    if dry_run:
        if not os.access(target, os.W_OK):
            raise RuntimeError("target not writable: %s" % target)
        report["would_backup"] = [rel for rel in sorted(files) if os.path.isfile(os.path.join(target, rel))]
        return report

    backed = []
    created = []
    for rel in sorted(files):
        dst = os.path.join(target, rel)
        if _unlink_leaf_symlink(dst):
            # 目标叶是符号链接：只删链接，链接指向的卷外文件不读不写不备份
            created.append(rel)
        elif os.path.isfile(dst):
            bdst = os.path.join(bdir, rel)
            os.makedirs(os.path.dirname(bdst), exist_ok=True)
            shutil.copy2(dst, bdst)
            backed.append(rel)
        else:
            created.append(rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(dst, "wb") as f:
            f.write(files[rel])
    # 回读校验
    for rel in sorted(files):
        got = _sha256(os.path.join(target, rel))
        if got != manifest["files"][rel]["sha256"]:
            raise RuntimeError("verify failed after write: %s" % rel)
        report["verified"].append(rel)
    mpath = os.path.join(target, MARKER)
    with open(mpath, "w", encoding="utf-8") as f:
        json.dump({"version": manifest.get("version"), "files": {k: v["sha256"] for k, v in manifest["files"].items()},
                   "installed_at": stamp, "backup": bdir if backed else None, "created": created}, f, indent=2, sort_keys=True)
    report["backup_dir"] = bdir if backed else None
    report["created"] = created
    report["restored"] = len(backed)
    return report


def rollback(target, backup_dir):
    """把 backup_dir 中的文件覆盖回 target；返回恢复的相对路径列表。"""
    if not os.path.isdir(backup_dir):
        raise ValueError("backup dir not found: %s" % backup_dir)
    restored = []
    removed = []
    for dirpath, _, names in os.walk(backup_dir):
        for n in names:
            src = os.path.join(dirpath, n)
            rel = os.path.relpath(src, backup_dir).replace(os.sep, "/")
            _check_parent_links(target, rel)
            dst = os.path.join(target, rel)
            _unlink_leaf_symlink(dst)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            restored.append(rel)
    # 部署新建的文件与 marker 在回滚时移除；覆盖前已存在的文件保持恢复后的内容
    mpath = os.path.join(target, MARKER)
    if os.path.isfile(mpath) and not os.path.islink(mpath):
        try:
            with open(mpath, "r", encoding="utf-8") as f:
                marker = json.load(f)
            for rel in marker.get("created", []) or []:
                if not isinstance(rel, str):
                    continue
                _check_parent_links(target, rel)
                dst = os.path.join(target, rel)
                if rel not in restored and (os.path.isfile(dst) or os.path.islink(dst)):
                    os.remove(dst)
                    removed.append(rel)
        finally:
            os.remove(mpath)
    for rel in restored + removed:
        parent = os.path.dirname(os.path.join(target, rel))
        while os.path.abspath(parent) != os.path.abspath(target) and os.path.isdir(parent) and not os.listdir(parent):
            os.rmdir(parent)
            parent = os.path.dirname(parent)
    # 若存在更早的备份链则由用户继续指定；这里只恢复本层
    return sorted(restored)


def main(argv=None):
    ap = argparse.ArgumentParser(description="部署 K230 智能公园包到已挂载的 /sdcard 卷")
    ap.add_argument("--bundle", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                                     "dist", "k230-sdcard.zip"))
    ap.add_argument("--target", default=None, help="挂载卷路径；省略时自动探测 /Volumes/CanMV 等")
    ap.add_argument("--scan-root", default="/Volumes", help=argparse.SUPPRESS)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--rollback", metavar="BACKUP_DIR", default=None)
    args = ap.parse_args(argv)
    target = args.target
    if args.rollback:
        if not target:
            print("rollback needs --target", file=sys.stderr)
            return 2
        print(json.dumps({"rolled_back": rollback(target, args.rollback)}, ensure_ascii=False))
        return 0
    if not os.path.isfile(args.bundle):
        print("bundle not found: %s (run tools/k230_pack.py first)" % args.bundle, file=sys.stderr)
        return 2
    if not target:
        found = detect_targets()
        # 名字里带 k230/canmv 的空目录或无关 U 盘不能自动认领；只接受已有本工具 marker 的卷，
        # 新板卡首次部署必须由用户显式 --target 指定挂载点。
        if not found and os.path.isdir(args.scan_root):
            for n in sorted(os.listdir(args.scan_root)):
                p = os.path.join(args.scan_root, n)
                if os.path.isdir(p) and not os.path.islink(p) and os.path.isfile(os.path.join(p, MARKER)):
                    found.append(p)
        if not found:
            print("NO_K230_VOLUME: 未检测到 K230 挂载卷（候选 %s）。需要：K230 板卡型号/固件、"
                  "当前如何暴露 /sdcard（CanMV IDE 文件传输或 USB 大容量存储）、挂载路径。" % ",".join(CANDIDATES),
                  file=sys.stderr)
            return EXIT_NO_DEVICE
        target = found[0]
    try:
        rep = flash(args.bundle, target, dry_run=args.dry_run, force=args.force)
    except Exception as e:
        print("FLASH_REFUSED: %s" % e, file=sys.stderr)
        return 1
    print(json.dumps(rep, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

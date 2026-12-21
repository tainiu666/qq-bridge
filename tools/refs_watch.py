#!/usr/bin/env python
# -*- coding: utf-8 -*-
r"""refs_watch — 盯住参考图库目录，素材变化时重建索引与姿势标签表。

监听目录（相对 --root，不存在的自动跳过）：
  refs/wardrobe  服装/姿势原图（软链 F:\ai\originals；只解开根软链，不跟子目录软链/重解析点）
  refs/depth     深度图（tools/pose_fill.py --kind depth 补）
  refs/openpose  骨架图（tools/pose_fill.py --kind openpose 补）
  refs/anime     动漫线稿/配色参考（如存在）

变化判定：把各文件的相对路径 + size + mtime_ns 排序后取 sha256 落 state/refs-watch.fp；
指纹没变就什么都不跑。检测到变化先去抖（默认 10s 内连续两次指纹一致），再依次执行：
  1) tools/wardrobe_index.py    重建 refs/wardrobe_index.json（含 srch 检索串）
  2) tools/pose_tags.py build   从 wardrobe_index.json 重建 refs/pose_tags.json
后台同款单实例锁 state/refs-watch.lock，日志 state/refs-watch.log（>1MB 轮转）。

用法：
  python tools/refs_watch.py                        # 常驻（默认 60s 扫一次）
  python tools/refs_watch.py --once                 # 跑一轮就退（计划任务用）
  python tools/refs_watch.py --once --force         # 无视指纹强制重建
  python tools/refs_watch.py --once --dry-run       # 只打印将执行的动作（不跑子脚本、不写状态）
  python tools/refs_watch.py --root <临时根> --state-dir <临时状态目录>   # 测试/沙箱
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, "state")
LOG = os.path.join(STATE, "refs-watch.log")
LOCK = os.path.join(STATE, "refs-watch.lock")
FP_FILE = os.path.join(STATE, "refs-watch.fp")
REF_DIRS = ("refs/wardrobe", "refs/depth", "refs/openpose", "refs/anime")
PY = sys.executable
LOCK_HANDLE = None
DRY_RUN = False


def configure_state(state_dir):
    global STATE, LOG, LOCK, FP_FILE
    STATE = os.path.abspath(state_dir)
    LOG = os.path.join(STATE, "refs-watch.log")
    LOCK = os.path.join(STATE, "refs-watch.lock")
    FP_FILE = os.path.join(STATE, "refs-watch.fp")


def log(msg):
    line = "%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    if not DRY_RUN:
        try:
            os.makedirs(STATE, exist_ok=True)
            if os.path.exists(LOG) and os.path.getsize(LOG) > 1_048_576:
                os.replace(LOG, LOG + ".1")
            with open(LOG, "a", encoding="utf-8") as f:
                f.write(line)
        except Exception:
            pass
    try:
        sys.stdout.write(line)
        sys.stdout.flush()
    except Exception:
        pass


def _walk_files(root_dir):
    """列出目录下常规文件，返回 [(目录内相对 posix 路径, size, mtime_ns)]。

    不跟随子目录软链/重解析点，并用 (st_dev, st_ino) 去重防环；跳过 . 开头的文件/目录。
    """
    real = os.path.realpath(root_dir)
    if not os.path.isdir(real):
        return []
    seen = set()
    out = []
    stack = [real]
    while stack:
        d = stack.pop()
        try:
            st = os.stat(d, follow_symlinks=True)
        except OSError:
            continue
        key = (st.st_dev, st.st_ino) if st.st_ino else os.path.normcase(os.path.realpath(d))
        if key in seen:
            continue
        seen.add(key)
        try:
            entries = sorted(os.scandir(d), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_symlink():
                    continue
                try:
                    if entry.is_junction():
                        continue
                except (AttributeError, OSError):
                    pass
                if entry.is_dir(follow_symlinks=False):
                    stack.append(entry.path)
                elif entry.is_file(follow_symlinks=False):
                    fst = entry.stat(follow_symlinks=False)
                    sub = os.path.relpath(entry.path, real).replace(os.sep, "/")
                    out.append((sub, fst.st_size, fst.st_mtime_ns))
            except OSError:
                continue
    return out


def fingerprint(root, ref_dirs=REF_DIRS):
    """返回 (sha256, rows)；rows 是 (root 下相对 posix 路径, size, mtime_ns)，只增删/改 mtime 都会变。"""
    rows = []
    root = os.path.abspath(root)
    for rel in ref_dirs:
        base = os.path.join(root, *rel.split("/"))
        if not os.path.isdir(base):
            continue
        for sub, size, mtime_ns in _walk_files(base):
            rows.append((rel + "/" + sub, size, mtime_ns))
    rows.sort()
    h = hashlib.sha256()
    for relp, size, mtime_ns in rows:
        h.update(("%s|%d|%d\n" % (relp, size, mtime_ns)).encode("utf-8", "replace"))
    return h.hexdigest(), rows


def read_fp():
    try:
        with open(FP_FILE, encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        return ""
    if not raw:
        return ""
    try:
        data = json.loads(raw)
    except ValueError:
        return raw  # 兼容纯 hash 文本
    return data.get("hash", "") if isinstance(data, dict) else ""


def write_fp(h, count):
    os.makedirs(STATE, exist_ok=True)
    tmp = FP_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"hash": h, "count": count, "updated": int(time.time())}, f, ensure_ascii=False)
    os.replace(tmp, FP_FILE)


def acquire_lock():
    global LOCK_HANDLE
    os.makedirs(STATE, exist_ok=True)
    handle = open(LOCK, "a+", encoding="ascii")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            if os.path.getsize(LOCK) == 0:
                handle.write(" ")
                handle.flush()
            handle.seek(0)
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                handle.close()
                return False
        else:
            import fcntl
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                handle.close()
                return False
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()))
        handle.flush()
        LOCK_HANDLE = handle
        return True
    except Exception:
        handle.close()
        raise


def owns_lock():
    handle = LOCK_HANDLE
    if handle is None or handle.closed:
        return False
    try:
        handle.seek(0)
        return int(handle.read().strip()) == os.getpid()
    except (OSError, ValueError):
        return False


def sync_commands(root):
    """构造两个重建命令；子脚本用仓库 tools/，输出目录全部按 root 覆盖，避免碰真实索引。"""
    root = os.path.abspath(root)
    refs = os.path.join(root, "refs")
    tools_dir = os.path.join(ROOT, "tools")
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["REFS_OUT"] = refs
    wardrobe = os.path.join(refs, "wardrobe")
    if os.path.isdir(wardrobe):
        env["REFS_WARDROBE_SRC"] = os.path.realpath(wardrobe)
    wardrobe_argv = [PY, os.path.join(tools_dir, "wardrobe_index.py")]
    if os.path.normcase(os.path.realpath(root)) == os.path.normcase(os.path.realpath(ROOT)):
        pose_argv = [PY, os.path.join(tools_dir, "pose_tags.py"), "build"]
    else:
        # pose_tags.py 的 INDEX/OUT 是从它自己文件位置算的；临时根下用 -c 覆盖后再 build，绝不写真实 refs。
        wrapper = ("import os, sys\n"
                   "tools_dir, root = sys.argv[1], sys.argv[2]\n"
                   "sys.path.insert(0, tools_dir)\n"
                   "import pose_tags\n"
                   "pose_tags.ROOT = root\n"
                   "pose_tags.INDEX = os.path.join(root, 'refs', 'wardrobe_index.json')\n"
                   "pose_tags.OUT = os.path.join(root, 'refs', 'pose_tags.json')\n"
                   "pose_tags.build()\n")
        pose_argv = [PY, "-c", wrapper, tools_dir, root]
    return [
        {"name": "wardrobe_index", "argv": wardrobe_argv, "env": env, "cwd": root, "timeout": 1800},
        {"name": "pose_tags", "argv": pose_argv, "env": env, "cwd": root, "timeout": 600},
    ]


def run_cmd(argv, env, cwd, timeout):
    t0 = time.time()
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        return p.returncode, (p.stdout or "") + (p.stderr or ""), time.time() - t0
    except subprocess.TimeoutExpired:
        return 124, "超时 %ds" % timeout, time.time() - t0
    except OSError as e:
        return 127, str(e), time.time() - t0


def sync_once(root, dry_run=False):
    ok = True
    for cmd in sync_commands(root):
        if dry_run:
            shown = " ".join(a if "\n" not in a else "<wrapper>" for a in cmd["argv"])
            log("[dry-run] 将运行 %s: %s" % (cmd["name"], shown))
            continue
        code, out, sec = run_cmd(cmd["argv"], cmd["env"], cmd["cwd"], cmd["timeout"])
        log("%s %.1fs exit=%d" % (cmd["name"], sec, code))
        tail = [l for l in out.strip().splitlines() if l.strip()][-6:]
        for line in tail:
            log("  | " + line)
        if code != 0:
            ok = False
            break  # 索引没建好就别跑 pose_tags
    return ok


def main(argv=None):
    global DRY_RUN
    ap = argparse.ArgumentParser(description="参考图库目录监听：变化时重建 wardrobe_index.json 与 pose_tags.json")
    ap.add_argument("--once", action="store_true", help="扫描一轮就退出")
    ap.add_argument("--interval", type=int, default=60, help="常驻扫描间隔秒（默认 60，最小 5）")
    ap.add_argument("--debounce", type=int, default=10, help="检测到变化后去抖等待秒数（默认 10）")
    ap.add_argument("--root", default=ROOT, help="仓库根目录（默认当前仓库）")
    ap.add_argument("--state-dir", default=None, help="状态目录（默认 <root>/state）")
    ap.add_argument("--force", action="store_true", help="无视指纹强制重建（配合 --once）")
    ap.add_argument("--dry-run", action="store_true", help="只打印将执行的动作：不跑子脚本、不写指纹/锁/日志")
    args = ap.parse_args(argv)
    DRY_RUN = bool(args.dry_run)
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    root = os.path.abspath(args.root)
    state_dir = os.path.abspath(args.state_dir) if args.state_dir else os.path.join(root, "state")
    configure_state(state_dir)
    interval = max(5, int(args.interval))
    if args.dry_run:
        h, rows = fingerprint(root)
        log("dry-run root=%s 监听 %d 个文件" % (root, len(rows)))
        if not rows:
            log("目录为空或不存在，跳过")
            return 0
        old = read_fp()
        if old == h and not args.force:
            log("无变化（%d 个文件），跳过" % len(rows))
            return 0
        log("检测到变化或强制重建（force=%s），将依次执行：" % args.force)
        sync_once(root, dry_run=True)
        return 0
    if not acquire_lock():
        log("已有实例在跑，退出")
        return 0
    log("watch start root=%s interval=%ds once=%s force=%s" % (root, interval, args.once, args.force))
    last_hash, last_rows = fingerprint(root)
    log("初始 %d 个文件 hash=%s" % (len(last_rows), last_hash[:12]))
    if args.once:
        if not last_rows:
            log("目录为空或不存在，跳过")
            return 0
        old = read_fp()
        if old == last_hash and not args.force:
            log("无变化（%d 个文件），跳过" % len(last_rows))
            return 0
        ok = sync_once(root)
        if ok:
            new_hash, new_rows = fingerprint(root)
            write_fp(new_hash, len(new_rows))
        return 0 if ok else 1
    log("进入常驻，间隔 %ds（--force 只在 --once 生效）" % interval)
    while True:
        time.sleep(interval)
        try:
            if not owns_lock():
                log("锁被接管，退出")
                return 0
        except Exception as e:
            log("锁状态异常，停止本实例：%s" % e)
            return 1
        h, rows = fingerprint(root)
        if h == last_hash:
            continue
        # 等文件写稳（连续两次指纹一致）再动，避免索引读到半个文件。
        for _ in range(6):
            time.sleep(max(1, min(args.debounce, 10)))
            h2, rows2 = fingerprint(root)
            if h2 == h:
                break
            h, rows = h2, rows2
        old_paths = {r[0] for r in last_rows}
        new_paths = {r[0] for r in rows}
        added = sorted(new_paths - old_paths)
        removed = sorted(old_paths - new_paths)
        log("检测到变化 +%d -%d" % (len(added), len(removed)))
        for a in added[:8]:
            log("  + " + a)
        for a in removed[:8]:
            log("  - " + a)
        if sync_once(root):
            last_hash, last_rows = fingerprint(root)
            write_fp(last_hash, len(last_rows))
        else:
            log("重建失败，下个周期重试")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)

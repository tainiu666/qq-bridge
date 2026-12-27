#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""lora_watch — 盯着 LoRA 目录，新文件一落地就自动建表并归类。

做三件事，全用已有脚本，不重复实现逻辑：
  1) tools/lora_sync.py [--civitai]   补 lora-meta.json / lora-aliases.json / lora-cn.json
  2) tools/lora_organize.py --apply   按中文名前缀挪进 角色/<作品> 或 非角色/<用途>
  3) 什么都没变就什么都不做（只读一次目录指纹，开销极小）

安全边界：
  - ComfyUI 正在出图（/queue 有 running）时推迟到空闲再动，避免搬走正在加载的文件
  - 单实例锁；日志轮转 1MB
  - --civitai 失败（断网/限流）自动退成离线同步，不重试死循环

用法：
  python tools/lora_watch.py            # 常驻
  python tools/lora_watch.py --once     # 跑一轮就退（计划任务用）
  python tools/lora_watch.py --interval 30
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, "state")
LOG = os.path.join(STATE, "lora-watch.log")
LOCK = os.path.join(STATE, "lora-watch.lock")
CFG = os.path.join(ROOT, "config.json")
COMFY = "http://127.0.0.1:8188"
DEFAULT_DIRS = [
    "F:/Comfy-Desktop/ComfyUI-Shared/models/loras",
    "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/models/loras",
]
PY = sys.executable
LOCK_HANDLE = None


def log(msg):
    line = "%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    try:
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


def lora_dir():
    try:
        cfg = json.load(open(CFG, encoding="utf-8-sig"))
        for c in (cfg.get("loraDir"), (cfg.get("imageGen") or {}).get("loraDir")):
            if c and os.path.isdir(c):
                return c
    except Exception:
        pass
    for d in DEFAULT_DIRS:
        if os.path.isdir(d):
            return d
    return DEFAULT_DIRS[0]


def fingerprint(root):
    rows = []
    for dp, dn, fns in os.walk(root):
        dn[:] = [x for x in dn if not x.startswith(".")]
        for fn in fns:
            if fn.lower().endswith(".safetensors") or fn.lower().endswith(".pt"):
                p = os.path.join(dp, fn)
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                rows.append((os.path.relpath(p, root).replace("\\", "/"), st.st_size, st.st_mtime_ns))
    rows.sort()
    return rows


def comfy_idle():
    try:
        with urllib.request.urlopen(COMFY + "/queue", timeout=3) as r:
            q = json.load(r)
        if not isinstance(q, dict) or not isinstance(q.get("queue_running"), list) or not isinstance(q.get("queue_pending"), list):
            raise ValueError("ComfyUI queue 响应结构异常")
        return not (q["queue_running"] or q["queue_pending"])
    except Exception as e:
        log("ComfyUI 队列状态未知，推迟同步：%s" % e)
        return None


def run(args, timeout=900, full=False):
    t0 = time.time()
    p = subprocess.run([PY] + args, cwd=ROOT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=timeout)
    out = (p.stdout or "") + (p.stderr or "")
    if full:
        return p.returncode, out, time.time() - t0
    tail = "\n".join([l for l in out.strip().splitlines() if l.strip()][-6:])
    return p.returncode, tail, time.time() - t0


def sync_once():
    code, tail, sec = run([os.path.join(ROOT, "tools", "lora_sync.py"), "--civitai"])
    if code != 0:
        log("sync --civitai 失败(exit %d)，退成离线同步" % code)
        code, tail, sec = run([os.path.join(ROOT, "tools", "lora_sync.py")])
    log("lora_sync %.1fs exit=%d" % (sec, code))
    for line in tail.splitlines():
        log("  | " + line)
    if code != 0:
        return False
    org_code, org_tail, org_sec = run([os.path.join(ROOT, "tools", "lora_organize.py"), "--apply"])
    log("lora_organize %.1fs exit=%d" % (org_sec, org_code))
    moved = [l for l in org_tail.splitlines() if "已移动" in l or "需移动" in l]
    for line in moved[:3]:
        log("  | " + line.strip())
    if org_code != 0:
        return False
    dump_triggers()
    audit_cards()
    return True


def audit_cards():
    """把角色卡缺卡/告警写进日志，避免新 LoRA 加进来后没人发现没建卡。"""
    code, out, sec = run([os.path.join(ROOT, "tools", "character_cards.py"), "audit", "--json"], full=True)
    if code not in (0, 1):
        log("角色卡审计失败 exit=%d" % code)
        return
    try:
        data = json.loads(out.strip())
    except Exception as e:
        log("角色卡审计解析失败 %s" % e)
        return
    missing = data.get("missing") or []
    issues = data.get("issues") or {}
    if missing or issues:
        log("角色卡待处理：缺卡 %d / 告警 %d" % (len(missing), len(issues)))
        for key in missing[:8]:
            log("  | 缺卡 " + str(key))
        for key, rows in list(issues.items())[:8]:
            log("  | 告警 %s：%s" % (key, "；".join(rows)))
    else:
        log("角色卡审计通过（%d 张）" % data.get("cards", 0))


def dump_triggers():
    """把 comfy_flow 的调校表导成桥接/控制台可读的触发词表。"""
    path = os.path.join(STATE, "lora-triggers.json")
    code, out, sec = run([os.path.join(ROOT, "tools", "comfy_flow.py"), "--dump-triggers"], full=True)
    if code != 0 or not out.strip().startswith("{"):
        log("导出触发词失败 exit=%d" % code)
        return
    try:
        data = json.loads(out)
    except Exception as e:
        log("导出触发词解析失败 %s" % e)
        return
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        log("lora-triggers.json %d 条" % len(data))
    except Exception as e:
        log("写 lora-triggers.json 失败 %s" % e)


def pid_alive(pid):
    try:
        import ctypes
        h = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
        if not h:
            return False
        code = ctypes.c_ulong()
        ctypes.windll.kernel32.GetExitCodeProcess(h, ctypes.byref(code))
        ctypes.windll.kernel32.CloseHandle(h)
        return code.value == 259  # STILL_ACTIVE
    except Exception:
        return False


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
    # Windows 会拒绝从第二个句柄读取已锁定的首字节，即使它属于同一个进程。
    handle = LOCK_HANDLE
    if handle is None or handle.closed or not os.path.samefile(handle.fileno(), LOCK):
        return False
    handle.seek(0)
    return int(handle.read().strip()) == os.getpid()


FP_FILE = os.path.join(STATE, "lora-watch.fp")


def fp_hash(rows):
    import hashlib
    h = hashlib.sha256()
    for r in rows:
        h.update(("%s|%d|%d\n" % r).encode("utf-8", "replace"))
    return h.hexdigest()


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    once = "--once" in sys.argv
    force = "--force" in sys.argv
    interval = 20
    for i, a in enumerate(sys.argv):
        if a == "--interval" and i + 1 < len(sys.argv):
            interval = max(5, int(sys.argv[i + 1]))
    if not acquire_lock():
        log("已有实例在跑，退出")
        return 0
    root = lora_dir()
    log("watch start root=%s interval=%ds once=%s" % (root, interval, once))
    last = fingerprint(root)
    log("初始 %d 个文件" % len(last))
    if once and force:
        try:
            os.remove(FP_FILE)
        except Exception:
            pass
    if once:
        if not last:
            log("目录为空，跳过")
            return 0
        h = fp_hash(last)
        try:
            old_h = open(FP_FILE).read().strip()
        except Exception:
            old_h = ""
        if h == old_h and not force:
            log("无变化（%d 个文件），跳过" % len(last))
            return 0
        ok = sync_once()
        if ok:
            try:
                open(FP_FILE, "w").write(h)
            except Exception:
                pass
        return 0 if ok else 1
    while True:
        time.sleep(interval)
        try:
            if not owns_lock():
                log("锁被接管，退出")
                return 0
        except (OSError, ValueError) as e:
            log("锁状态异常，停止本实例：%s" % e)
            return 1
        cur = fingerprint(root)
        if cur != last:
            # 等文件写稳（连续两次一致）再动，避免搬到半个文件
            stable = cur
            for _ in range(6):
                time.sleep(5)
                again = fingerprint(root)
                if again == stable:
                    break
                stable = again
            added = [r[0] for r in stable if r not in last]
            removed = [r[0] for r in last if r not in stable]
            log("检测到变化 +%d -%d" % (len(added), len(removed)))
            for a in added[:8]:
                log("  + " + a)
            while True:
                idle = comfy_idle()
                if idle is True:
                    break
                log("ComfyUI 正在出图或状态未知，推迟 30s")
                time.sleep(30)
            if sync_once():
                last = fingerprint(root)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)

#!/usr/bin/env python
"""ComfyUI 内存管家 —— 空闲时把模型权重还给系统。

为什么需要：
  ComfyUI 把 SDXL / Qwen-Image 的权重常驻在 Python 堆里。8GB 显存卡上两套
  工作流交替跑，CPU 侧私有内存能堆到 12GB 以上，而且「0 models unloaded」
  说明它只卸显存、不还 RAM。打一次 POST /free (unload_models+free_memory)
  就能把这块退回去，已验证 12.6GB -> 4.5GB。

用法：
  python comfy_ctl.py free                      立刻释放
  python comfy_ctl.py status                    看 RAM / 队列 / 是否空闲
  python comfy_ctl.py daemon                    常驻：空闲 N 秒自动释放
  python comfy_ctl.py daemon --once             只跑一轮决策，方便测
选项：
  --idle 300     连续空闲多少秒才释放（默认 300 = 5 分钟）
  --floor 2500   可用内存低于这么多 MB 时不等到 idle，直接放（默认 2500）
  --interval 5   轮询间隔秒
  --port 8188
"""
import json, os, sys, time, ctypes, urllib.request

HOST = "http://127.0.0.1:%s"
LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".comfy-idle-free.log")
LOG = os.path.abspath(LOG)


class MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong),
        ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def ram():
    """返回 (总MB, 可用MB, 占用百分比)。"""
    st = MEMORYSTATUSEX()
    st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
    return (st.ullTotalPhys // 1048576, st.ullAvailPhys // 1048576, st.dwMemoryLoad)


def log(msg):
    line = "%s  %s\n" % (time.strftime("%m-%d %H:%M:%S"), msg)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 2 * 1024 * 1024:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass


def http(path, payload=None, timeout=8):
    host = HOST % PORT
    if payload is None:
        with urllib.request.urlopen(host + path, timeout=timeout) as r:
            return json.loads(r.read().decode() or "{}")
    req = urllib.request.Request(host + path, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode()
        return json.loads(body) if body.strip() else {}


def do_free(reason=""):
    t, a, pct = ram()
    try:
        http("/free", {"unload_models": True, "free_memory": True}, timeout=30)
    except Exception as e:
        log("free 失败: %s" % e)
        return False
    time.sleep(2)
    t2, a2, pct2 = ram()
    log("已释放模型缓存 (%s)  可用 %dMB -> %dMB  占用 %d%% -> %d%%" % (reason or "手动", a, a2, pct, pct2))
    return True


def probe():
    """返回 (是否忙, 队列长度, 最新任务 id)。服务没起来返回 (False, -1, None)。"""
    try:
        q = http("/queue", timeout=4)
    except Exception:
        return False, -1, None
    run = len(q.get("queue_running") or [])
    pend = len(q.get("queue_pending") or [])
    last = None
    try:
        h = http("/history?max_items=1", timeout=4)
        if h:
            last = list(h.keys())[-1]
    except Exception:
        pass
    return (run + pend) > 0, run + pend, last


def cmd_free():
    print("释放前: 可用 %dMB / 共 %dMB（占用 %d%%）" % (ram()[1], ram()[0], ram()[2]))
    ok = do_free("手动")
    print("释放后: 可用 %dMB / 共 %dMB（占用 %d%%）" % (ram()[1], ram()[0], ram()[2]))
    return 0 if ok else 1


def cmd_status():
    busy, n, last = probe()
    t, a, pct = ram()
    print("RAM      共 %dMB / 可用 %dMB（占用 %d%%）" % (t, a, pct))
    if n < 0:
        print("ComfyUI  没在监听 %s" % (HOST % PORT))
        return 1
    print("队列     %s（%d 个任务）  最近任务=%s" % ("忙" if busy else "空闲", n, last))
    return 0


def cmd_daemon(idle, floor, interval, once):
    if once:
        busy, n, last = probe()
        t, a, pct = ram()
        print("busy=%s queue=%d last=%s avail=%dMB pct=%d%% floor=%d" % (busy, n, last, a, pct, floor))
        if a < floor:
            print("可用内存低于 floor，应释放")
        return 0
    log("管家启动 idle=%ds floor=%dMB interval=%ds port=%s" % (idle, floor, interval, PORT))
    last_active = time.time()
    last_task = None
    freed_for = None          # 记录“这一轮空闲已经释放过了”，避免反复打 /free
    while True:
        try:
            busy, n, last = probe()
            t, a, pct = ram()
            if busy:
                last_active = time.time()
                freed_for = None
            if last and last != last_task:
                last_task = last
                last_active = time.time()
                freed_for = None
            idle_s = time.time() - last_active
            if n >= 0 and idle_s >= idle and freed_for != last_task:
                if a < floor or idle_s >= idle:
                    do_free("空闲 %ds" % int(idle_s))
                    freed_for = last_task
            elif a < floor and n >= 0 and idle_s >= 20 and freed_for != last_task:
                do_free("可用内存 %dMB < %dMB" % (a, floor))
                freed_for = last_task
        except Exception as e:
            log("轮询异常: %s" % e)
        time.sleep(interval)


if __name__ == "__main__":
    args = sys.argv[1:]
    PORT = "8188"
    if "--port" in args:
        PORT = args[args.index("--port") + 1]
    cmd = args[0] if args else "status"
    if cmd == "free":
        sys.exit(cmd_free())
    if cmd == "status":
        sys.exit(cmd_status())
    if cmd == "daemon":
        def opt(name, default):
            return type(default)(args[args.index(name) + 1]) if name in args else default
        sys.exit(cmd_daemon(opt("--idle", 300), opt("--floor", 2500), opt("--interval", 5), "--once" in args))
    print(__doc__)
    sys.exit(2)

#!/usr/bin/env python
"""start-tts-when-idle.py —— 等 ComfyUI 队列空了再把 GPT-SoVITS 拉起来。

为什么需要它（2026-12-01）：
这张卡只有 8.6GB 显存。ComfyUI 画图时 SDXL 就能吃掉 7GB，
此时启动 v2ProPlus（还要 2GB）必然被挤死——表现是 uvicorn 打印完
"Uvicorn running" 后进程立刻消失，日志里连 traceback 都没有。
所以启动 TTS 必须等画图队列清空；空闲 5 分钟 ComfyUI 的 comfy_ctl
daemon 会把模型卸到 2500MB 地板，那时才有地方放下 TTS。
"""
import json
import socket
import subprocess
import sys
import time
import urllib.request

COMFY = "http://127.0.0.1:8188"
TTS_PY = r"F:/tts/gsv/Scripts/python.exe"
TTS_DIR = r"F:/tts/GPT-SoVITS-main"
LOG = r"E:/qq-bridge/state/tts-api.log"


def queue_busy():
    try:
        with urllib.request.urlopen(COMFY + "/queue", timeout=8) as r:
            d = json.load(r)
        return len(d.get("queue_running", [])) + len(d.get("queue_pending", []))
    except Exception:
        return 0


def port_open(port=15080):
    s = socket.socket()
    s.settimeout(1.0)
    try:
        return s.connect_ex(("127.0.0.1", port)) == 0
    finally:
        s.close()


def free_vram():
    try:
        req = urllib.request.Request(
            COMFY + "/free",
            data=b'{"unload_models":true,"free_memory":true}',
            headers={"content-type": "application/json"},
            method="POST",
        )
        urllib.request.urlopen(req, timeout=15).read()
    except Exception:
        pass


def main():
    if port_open():
        print("already running", flush=True)
        return 0
    for i in range(25):
        b = queue_busy()
        print("tick", i, "busy", b, flush=True)
        if b == 0:
            break
        time.sleep(20)
    else:
        print("comfy still busy, give up", flush=True)
        return 2

    free_vram()
    time.sleep(4)
    log = open(LOG, "ab")
    flags = 0
    if hasattr(subprocess, "DETACHED_PROCESS"):
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    p = subprocess.Popen(
        [TTS_PY, "api_v2.py", "-a", "127.0.0.1", "-p", "15080"],
        cwd=TTS_DIR, stdout=log, stderr=log, creationflags=flags,
    )
    print("spawned", p.pid, flush=True)
    for _ in range(40):
        time.sleep(5)
        if port_open():
            print("up pid", p.pid, flush=True)
            return 0
    print("port never opened", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())

# -*- coding: utf-8 -*-
"""把 SnowLuma 的接收静默阈值调宽，消除空闲期 receive path stale 误报。
SnowLuma 更新会覆盖 index.mjs，更新后重跑本脚本即可。"""
import os, shutil, sys, time

ROOT = sys.argv[1] if len(sys.argv) > 1 else r"E:\SnowLuma"
P = os.path.join(ROOT, "index.mjs")
OLD_AFTER = "var RECEIVE_STALE_AFTER_MS = 9e4;"
NEW_AFTER = "var RECEIVE_STALE_AFTER_MS = 33e4;"
OLD_CONFIRM = "var RECEIVE_STALE_CONFIRM_MS = 15e3;"
NEW_CONFIRM = "var RECEIVE_STALE_CONFIRM_MS = 3e4;"

src = open(P, encoding="utf-8").read()
if NEW_AFTER in src and NEW_CONFIRM in src:
    print("[SKIP] 阈值已是补丁状态 (330s / 30s)"); sys.exit(0)
if OLD_AFTER not in src or OLD_CONFIRM not in src:
    print("[FAIL] 锚点未命中，SnowLuma 版本可能变了，需人工核对"); sys.exit(2)

bak = P + ".bak-stale-" + time.strftime("%Y%m%d-%H%M%S")
shutil.copy2(P, bak)
print("[BAK]", bak)

src = src.replace(OLD_AFTER, NEW_AFTER).replace(OLD_CONFIRM, NEW_CONFIRM)
open(P, "w", encoding="utf-8", newline="").write(src)
print("[OK] RECEIVE_STALE_AFTER_MS 90s -> 330s, CONFIRM 15s -> 30s")

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""lora_organize — 把 LoRA 目录按「角色/作品」「非角色/用途」分成两级子目录。

分类依据是 state/lora-cn.json 的中文名前缀（角色·/风格·/姿势·/服装·/解剖·/视频·），
再从中括号里的作品名决定二级目录。没标注的落到「非角色/其他」。

安全要点：
  - 只搬本次点名的 LoRA 目录里的文件，别处一律不碰
  - 同名目标已存在就跳过并报出来，不覆盖
  - 默认 dry-run，必须显式 --apply 才真搬
  - 搬完 ComfyUI 里的名字会变成「角色/鸣潮/xxx.safetensors」，
    所以 src/bridge.js 的 /api/loras/list 和 tools/lora_sync.py 必须支持递归，否则会瞎
"""
import json
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CN_FILE = os.path.join(ROOT, "state", "lora-cn.json")
CFG_FILE = os.path.join(ROOT, "config.json")
DEFAULT_DIRS = [
    "F:/Comfy-Desktop/ComfyUI-Shared/models/loras",
    "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/models/loras",
]
EXT = ".safetensors"

OWNER_FILES = {"DeepseekChan_illust.safetensors"}

SERIES = [
    ("鸣潮", "角色/鸣潮"), ("wuthering waves", "角色/鸣潮"),
    ("星穹铁道", "角色/星穹铁道"), ("star rail", "角色/星穹铁道"),
    ("原神", "角色/原神"), ("genshin", "角色/原神"),
    ("终末地", "角色/终末地"), ("endfield", "角色/终末地"),
    ("明日方舟", "角色/明日方舟"), ("arknights", "角色/明日方舟"),
    ("崩坏3", "角色/崩坏3"), ("honkai impact", "角色/崩坏3"),
    ("碧蓝航线", "角色/其他"), ("蔚蓝档案", "角色/其他"), ("绝区零", "角色/绝区零"),
]
BY_PREFIX = [
    ("画质", "非角色/风格画质"), ("风格", "非角色/风格画质"), ("画风", "非角色/风格画质"),
    ("表情", "非角色/姿势表情"), ("姿势", "非角色/姿势表情"),
    ("服装", "非角色/服装"),
    ("解剖", "非角色/解剖特写"),
    ("视频", "非角色/视频"),
]


def load_json(p, d):
    try:
        with open(p, encoding="utf-8-sig") as f:
            value = json.load(f)
    except FileNotFoundError:
        return d
    except (OSError, json.JSONDecodeError) as e:
        raise RuntimeError("拒绝整理：JSON 表不可读取 %s：%s" % (p, e)) from e
    if not isinstance(value, type(d)):
        raise RuntimeError("拒绝整理：JSON 表结构不正确 %s" % p)
    return value


def lora_dir():
    cfg = load_json(CFG_FILE, {})
    for c in (cfg.get("loraDir"), (cfg.get("imageGen") or {}).get("loraDir")):
        if c and os.path.isdir(c):
            return c
    for d in DEFAULT_DIRS:
        if os.path.isdir(d):
            return d
    return DEFAULT_DIRS[0]


def scan(root):
    """递归列出所有 LoRA，返回 [(相对路径, 文件名)]。"""
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [x for x in dirnames if not x.startswith(".")]
        for fn in filenames:
            if not fn.lower().endswith(EXT):
                continue
            rel = os.path.relpath(os.path.join(dirpath, fn), root).replace("\\", "/")
            out.append((rel, fn))
    return sorted(out)


META_FILE = os.path.join(ROOT, "state", "lora-meta.json")

# 千问（qwen21）专用用途目录：底座不同不能混挂，单独一层一眼看清
QWEN_PREFIX = "非角色/千问-"


def base_of(fn, meta):
    m = meta.get(fn) or {}
    b = str(m.get("base") or "").lower()
    if "qwen" in b:
        return "qwen21"
    return "sdxl"

def classify(fn, cn_label, base="sdxl"):
    if fn in OWNER_FILES:
        return "角色/本人"
    lab = str(cn_label or "")
    head = lab.split("·")[0] if "·" in lab else ""
    if head == "角色":
        blob = lab.lower()
        if "本人" in lab or "deepseek" in blob:
            return "角色/本人"
        for key, target in SERIES:
            if key.lower() in blob:
                return target
        return "角色/其他"
    for pre, target in BY_PREFIX:
        if head == pre:
            # 千问 LoRA 挂到光辉上直接废图，按底座分开放
            if base == "qwen21" and target.startswith("非角色/") and head != "视频":
                return QWEN_PREFIX + target.split("/", 1)[1]
            return target
    if not lab:
        return "非角色/其他"
    return "非角色/其他"


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    apply = "--apply" in sys.argv[1:]
    root = lora_dir()
    try:
        cn = load_json(CN_FILE, {})
        meta = load_json(os.path.join(ROOT, "state", "lora-meta.json"), {})
    except RuntimeError as e:
        print(str(e), file=sys.stderr)
        return 2
    items = scan(root)
    plan, conflicts = [], []
    for rel, fn in items:
        target = classify(fn, cn.get(fn), base_of(fn, meta))
        if os.path.dirname(rel).replace("\\", "/") == target:
            continue
        dest_dir = os.path.join(root, target.replace("/", os.sep))
        dest = os.path.join(dest_dir, fn)
        if os.path.exists(dest):
            conflicts.append((rel, target + "/" + fn))
            continue
        plan.append((rel, target + "/" + fn, cn.get(fn, "")))

    print("[lora_organize] %s  %s" % ("DRY-RUN" if not apply else "APPLY", root))
    print("  扫描 %d 个文件，需移动 %d 个，名称冲突跳过 %d 个" % (len(items), len(plan), len(conflicts)))
    by_dir = {}
    for _, dest, lab in plan:
        by_dir.setdefault(os.path.dirname(dest), []).append((dest.split("/")[-1], lab))
    for d in sorted(by_dir):
        print("  %s/  (%d)" % (d, len(by_dir[d])))
        for fn, lab in sorted(by_dir[d]):
            print("      %-46s %s" % (fn[:46], lab))
    if conflicts:
        print("  !! 目标已存在，未覆盖：")
        for a, b in conflicts:
            print("      %s -> %s" % (a, b))
    if not apply:
        print("\n  加 --apply 才真移动。")
        return 0
    moved = 0
    for rel, dest, _ in plan:
        src = os.path.join(root, rel.replace("/", os.sep))
        dst = os.path.join(root, dest.replace("/", os.sep))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(src, dst)
        moved += 1
    # 清掉搬空的原目录（只清空的，不删有内容的）
    for dirpath, dirnames, filenames in os.walk(root, topdown=False):
        if dirpath == root:
            continue
        if not os.listdir(dirpath):
            os.rmdir(dirpath)
    print("  已移动 %d 个文件" % moved)
    return 0


if __name__ == "__main__":
    sys.exit(main())

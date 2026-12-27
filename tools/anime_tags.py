#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""二次元标签库检索（中文 -> Danbooru 标准英文 tag）

数据来源：ai-costume-gallery-zh 的 anime-zh.json（1027 条）
本地位置：refs/anime/anime-zh.json

为什么要有这个：
    写 prompt 时最烦的就是「双马尾」「泡泡袖」「二郎腿」这类中文不知道怎么
    翻成模型认识的标准英文 tag。这个库已经把中文名 -> 英文 tag 对好了，
    直接查出来抄进 prompt 就行，不用自己猜。

用法:
    python tools/anime_tags.py search --q 双马尾
    python tools/anime_tags.py search --q 泳装|比基尼 --limit 8
    python tools/anime_tags.py search --q 躺 --mode pose
    python tools/anime_tags.py list --mode hair --limit 20
    python tools/anime_tags.py json --q 双马尾

参数:
    --q     中文关键词，空格=同时满足，| =或，＋ 也当分隔符
    --mode  outfit / hair / pose（不填=不限）
    --limit 条数，默认 10
    --json  输出 json 数组（给程序用）

输出格式（每行）:
    名称｜英文标签｜分类
"""
import argparse
import json
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

REF = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "refs")
DATA = os.path.join(REF, "anime", "anime-zh.json")


def load():
    if not os.path.exists(DATA):
        sys.exit("ERROR=找不到 %s" % DATA)
    with open(DATA, encoding="utf-8") as f:
        return json.load(f)


def hit(it, query):
    if not query:
        return True
    blob = (it.get("检索") or "") + " " + (it.get("名称") or "") + " " + (it.get("标签") or "")
    blob = blob.lower()
    for group in query.split("|"):
        words = [w for w in group.replace("＋", " ").split() if w]
        if words and all(w.lower() in blob for w in words):
            return True
    return False


def _rank(it, query):
    q = (query or "").strip().lower()
    name = str(it.get("名称") or "").lower()
    tags = str(it.get("标签") or "").lower()
    if not q:
        return (0, it.get("id") or "")
    if name == q:
        return (0, name)
    if name.startswith(q) or name.endswith(q):
        return (1, name)
    if q in name:
        return (2, name)
    if q in tags:
        return (3, tags)
    return (4, name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["search", "list", "json"])
    ap.add_argument("--q", default="")
    ap.add_argument("--mode", default="")
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    items = load()
    matches = []
    for it in items:
        if a.mode and it.get("模式") != a.mode:
            continue
        if hit(it, a.q):
            matches.append(it)
    if a.q:
        matches.sort(key=lambda it: _rank(it, a.q))
    out = matches[:max(1, a.limit)]

    if a.json or a.cmd == "json":
        rows = [
            {
                "id": it.get("id"),
                "mode": it.get("模式"),
                "cat": it.get("分类"),
                "name": it.get("名称"),
                "tags": it.get("标签"),
            }
            for it in out
        ]
        print(json.dumps(rows, ensure_ascii=False, indent=1))
        return

    if not out:
        print("（没查到，换个词试试）")
        return
    for it in out:
        print("%s｜%s｜%s" % (it.get("名称"), it.get("标签"), it.get("分类")))


if __name__ == "__main__":
    main()

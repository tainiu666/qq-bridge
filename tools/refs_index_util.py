# -*- coding: utf-8 -*-
"""参考图索引的检索文本工具（refs.py 与 wardrobe_index.py 共用）。"""


def _flatten(value, out):
    if isinstance(value, str):
        if value:
            out.append(value)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _flatten(item, out)
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        out.append(str(value))


def search_text(item):
    """返回小写检索串。索引已有 srch 直接复用；旧/重建索引缺 srch 时从条目字段现算，避免中文检索静默失效。"""
    if not isinstance(item, dict):
        return ""
    cached = item.get("srch")
    if isinstance(cached, str) and cached.strip():
        return cached.lower()
    parts = []
    for key, value in item.items():
        if key == "srch":
            continue
        _flatten(value, parts)
    return " ".join(parts).lower()

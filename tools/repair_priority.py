#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""局部修复优先级：仅对单人、明确局部缺陷的小框做保守筛选。纯函数，不加载模型。"""

import math
import re

KINDS = ("face", "hand", "clothes")
MAX_REGIONS = 2          # 少量小框
MAX_AREA_RATIO = 0.15    # 单框面积占全图上限
MIN_SIDE = 8             # 最小边长（像素）
MIN_REMAINING = 30.0     # 剩余预算下限（秒）
_LOCAL_WORDS = ("脸", "面", "五官", "眼", "嘴", "鼻", "手", "指", "服装", "衣服", "衣", "裙", "上衣", "外套",
                "face", "portrait", "eye", "hand", "finger", "cloth", "shirt", "dress", "skirt", "outfit", "garment")
_GLOBAL_WORDS = ("整体", "全图", "全局", "整张", "构图", "曝光", "过曝", "欠曝", "偏暗", "偏亮", "色偏",
                 "偏色", "饱和", "色调", "噪点", "画质", "分辨率", "清晰度", "光照", "对比度", "背景",
                 "global", "overall", "whole", "composition", "exposure", "saturation", "color cast",
                 "noise", "lighting", "contrast", "resolution", "sharpness", "background", "backdrop",
                 "blur", "模糊", "虚焦", "失焦", "haze", "雾")


def _size(size):
    if not isinstance(size, (list, tuple)) or len(size) != 2:
        return None
    vals = []
    for v in size:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return None
        f = float(v)
        if not math.isfinite(f):
            return None
        vals.append(int(round(f)))
    W, H = vals
    return (W, H) if W >= 1 and H >= 1 else None


def _box(raw, W, H):
    """校验收敛，不裁剪、不扩边；越界或过小/过大返回 None。"""
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    vals = []
    for v in raw:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return None
        f = float(v)
        if not math.isfinite(f):
            return None
        vals.append(int(round(f)))
    x1, y1, x2, y2 = vals
    if x1 < 0 or y1 < 0 or x2 > W or y2 > H:
        return None
    w, h = x2 - x1, y2 - y1
    if w < MIN_SIDE or h < MIN_SIDE:
        return None
    if w * h > MAX_AREA_RATIO * W * H:
        return None
    return (x1, y1, x2, y2)


def _overlap(a, b):
    return min(a[2], b[2]) > max(a[0], b[0]) and min(a[3], b[3]) > max(a[1], b[1])


def _issue_texts(issues):
    if isinstance(issues, (str, dict)):
        issues = (issues,)
    out = []
    try:
        items = issues or ()
        for item in items:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict):
                out.append(str(item.get("message") or item.get("code") or item))
            elif item is not None:
                out.append(str(item))
    except TypeError:
        return out
    return out


def _is_global_issue(text):
    low = str(text or "").lower()
    for part in re.split(r"[，,。；;\n]", low):
        if any(w in part for w in _GLOBAL_WORDS) and not any(w in part for w in _LOCAL_WORDS):
            return True
    return False


def _remaining_ok(remaining):
    if remaining is None or isinstance(remaining, bool):
        return False
    try:
        r = float(remaining)
    except (TypeError, ValueError):
        return False
    return math.isfinite(r) and r >= MIN_REMAINING


def plan_repair(regions, size, remaining, *, people=1, issues=()):
    """纯函数：返回 {"regions": list, "reason": str}，不修改入参、不扩大区域。"""
    try:
        if isinstance(people, bool) or int(people) != 1:
            return {"regions": [], "reason": "非单人图，不做局部修复"}
    except (TypeError, ValueError):
        return {"regions": [], "reason": "人数无效，不做局部修复"}
    dims = _size(size)
    if not dims:
        return {"regions": [], "reason": "图片尺寸无效，不做局部修复"}
    W, H = dims
    if any(_is_global_issue(t) for t in _issue_texts(issues)):
        return {"regions": [], "reason": "存在全局缺陷，局部修复无法解决，不修"}
    if not _remaining_ok(remaining):
        return {"regions": [], "reason": "剩余时间不足 %.0f 秒，不修" % MIN_REMAINING}
    if not isinstance(regions, (list, tuple)) or not regions:
        return {"regions": [], "reason": "没有可用的局部缺陷区域"}
    chosen = []
    skipped = 0
    for item in regions:
        if not isinstance(item, dict):
            skipped += 1
            continue
        kind = item.get("kind")
        kind = kind.strip().lower() if isinstance(kind, str) else None
        box = _box(item.get("box"), W, H) if kind in KINDS else None
        if not box or _is_global_issue(item.get("reason")):
            skipped += 1
            continue
        if any(_overlap(box, c["box"]) for c in chosen) or len(chosen) >= MAX_REGIONS:
            skipped += 1
            continue
        out = dict(item)
        out["kind"] = kind
        out["box"] = list(box)
        chosen.append(out)
    if not chosen:
        return {"regions": [], "reason": "候选区域均未通过保守过滤，不修"}
    reason = "单人局部缺陷，选中 %d 个小框做局部修复" % len(chosen)
    if skipped:
        reason += "（保守过滤掉 %d 个区域）" % skipped
    return {"regions": chosen, "reason": reason}

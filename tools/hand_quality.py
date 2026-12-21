# -*- coding: utf-8 -*-
"""手部质量检查：预筛手框 + 身体腕点交叉复核 + 可选 MediaPipe 21 点（离线，不联网）。

inspect_hands(path, prescreen=None, prompt="") ->
    {"boxes": [[x1, y1, x2, y2], ...], "warnings": [中文], "penalty": 0..10, "source": str}
- 预筛强框采用；弱手框只在身体腕点佐证时保留，否则按误检提示、不计入手数。
- 身体腕点用 pose_local.detect（CPU）交叉复核；可选 MediaPipe 21 点补框/发现遮挡。
- 模型缺失、失败或手部缺失都只记警告并降级，不联网、不硬拒。
- 独立测试注入：设模块级 PRESCREEN_RUN / POSE_RUN / LANDMARK_RUN，或调用 set_hooks()。
"""
import importlib.util
import math
import os
import re
import sys

_TOOLS = os.path.dirname(os.path.abspath(__file__))
if _TOOLS not in sys.path:
    sys.path.append(_TOOLS)

WEAK_CONF = 0.5
WRIST_CONF = 0.45
WRIST_NAMES = {9: "左腕", 10: "右腕"}
_GLOVE_RE = re.compile(r"手套|glove|mitten|hand[ -]?wrap|缠手|绷带|护手|手甲", re.I)
_HOLD_RE = re.compile(
    r"holding|holds?\b|grip(?:ping|s)?\b|grasp(?:ing|s)?\b|grabb?(?:ing|ed)?\b|"
    r"clutch(?:ing|ed)?\b|hug(?:ging|s)?\b|embrac\w*|carry(?:ing)?\b|"
    r"握|拿|持|抓|攥|抱|捧|托|提|牵|端|遮挡|遮住|occlud\w*|covered by|道具|\bobject", re.I)

# 测试注入点：None 表示走默认实现（真实文件/模型）。
PRESCREEN_RUN = None   # f(path) -> detail_prescreen.run 报告
POSE_RUN = None        # f(path) -> pose_local.detect 结构
LANDMARK_RUN = None    # f(path, size) -> [{"box": [...], "visible": n, "total": 21}]

def set_hooks(prescreen=None, pose=None, landmark=None):
    """独立测试用：注入/清空三个后端（不触发任何真实模型）。"""
    global PRESCREEN_RUN, POSE_RUN, LANDMARK_RUN
    PRESCREEN_RUN, POSE_RUN, LANDMARK_RUN = prescreen, pose, landmark

def _num(value, default=None):
    try: value = float(value)
    except (TypeError, ValueError): return default
    return value if math.isfinite(value) else default

def _short(exc):
    return str(exc).replace("\n", " ")[:80]

def _box(raw):
    if isinstance(raw, dict): raw = raw.get("box") or raw.get("bbox")
    if not isinstance(raw, (list, tuple)) or len(raw) != 4: return None
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals): return None
    x1, y1, x2, y2 = [int(round(v)) for v in vals]
    return [x1, y1, x2, y2] if x2 > x1 and y2 > y1 else None

def _items(entries):
    out = []
    for entry in entries or []:
        box = _box(entry)
        if box is not None:
            conf = _num(entry.get("conf"), 1.0) if isinstance(entry, dict) else 1.0
            out.append({"box": box, "conf": conf})
    return out

def _iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    if not inter: return 0.0
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union else 0.0

def _dedupe(items, thr=0.5):
    keep = []
    for item in sorted(items, key=lambda z: -z["conf"]):
        if all(_iou(item["box"], k["box"]) < thr for k in keep): keep.append(item)
    return keep

def _size(raw):
    if isinstance(raw, (list, tuple)) and len(raw) >= 2:
        w, h = _num(raw[0]), _num(raw[1])
        if w and h and w > 0 and h > 0: return int(w), int(h)
    return None

def _wrists(pose):
    out = []
    if not isinstance(pose, dict): return out
    for row in pose.get("poses") or []:
        if not isinstance(row, (list, tuple)) or len(row) < 17: continue
        for idx, side in WRIST_NAMES.items():
            point = row[idx]
            if not isinstance(point, (list, tuple)) or len(point) < 3: continue
            x, y, conf = _num(point[0]), _num(point[1]), _num(point[2])
            if x is not None and y is not None and conf is not None and conf >= WRIST_CONF:
                out.append({"x": x, "y": y, "side": side})
    return out

def _wrist_dist(wrist, box):
    dx = max(box[0] - wrist["x"], 0.0, wrist["x"] - box[2])
    dy = max(box[1] - wrist["y"], 0.0, wrist["y"] - box[3])
    return math.hypot(dx, dy)

def _wrist_tol(box):
    return 0.75 * max(box[2] - box[0], box[3] - box[1]) + 4.0

def _near_wrist(box, wrists):
    tol = _wrist_tol(box)
    return any(_wrist_dist(w, box) <= tol for w in wrists)

def _center_in(inner, outer):
    cx, cy = (inner[0] + inner[2]) / 2.0, (inner[1] + inner[3]) / 2.0
    return outer[0] <= cx <= outer[2] and outer[1] <= cy <= outer[3]

def _default_prescreen(path):
    import detail_prescreen
    return detail_prescreen.run(path)

def _default_pose(path):
    import pose_local
    return pose_local.detect(path)

def _landmark_reason():
    if importlib.util.find_spec("mediapipe") is None: return "未安装 mediapipe"
    return "mediapipe 不含可离线使用的 solutions.hands 模型"

def _default_landmarks(path, size=None, wrists=()):
    """可选 MediaPipe 21 点（用包内自带模型，不下载、不联网）；不可用时返回 None。"""
    if os.path.isfile(os.path.join(os.path.dirname(__file__), "..", "models", "art-quality", "hand_landmarker.task")):
        from art_quality import hand_landmarks
        return hand_landmarks(path, wrists)
    if importlib.util.find_spec("mediapipe") is None: return None
    import numpy as np
    import mediapipe as mp
    from PIL import Image
    hands_api = getattr(getattr(mp, "solutions", None), "hands", None)
    if hands_api is None: return None
    with Image.open(path) as im: rgb = np.asarray(im.convert("RGB"))
    h, w = rgb.shape[:2]
    out = []
    with hands_api.Hands(static_image_mode=True, max_num_hands=4,
                         min_detection_confidence=0.4) as model:
        result = model.process(rgb)
        hands = getattr(result, "multi_hand_landmarks", None) or []
        handedness = getattr(result, "multi_handedness", None) or []
        for i, hand in enumerate(hands):
            points = hand.landmark
            xs = [p.x * w for p in points]
            ys = [p.y * h for p in points]
            visible = sum(1 for p in points if -0.02 <= p.x <= 1.02 and -0.02 <= p.y <= 1.02)
            score = 1.0
            try: score = float(handedness[i].classification[0].score)
            except (IndexError, AttributeError, TypeError): pass
            box = _box([min(xs), min(ys), max(xs), max(ys)])
            if box:
                out.append({"box": box, "visible": visible, "total": len(points),
                            "score": round(score, 3)})
    return out

def inspect_hands(path, prescreen=None, prompt=""):
    warnings, sources = [], []
    penalty = 0.0

    def warn(message):
        if message and message not in warnings: warnings.append(message)

    def bump(value):
        nonlocal penalty
        penalty = min(10.0, penalty + value)

    text = prompt if isinstance(prompt, str) else ("" if prompt is None else str(prompt))
    glove, hold = bool(_GLOVE_RE.search(text)), bool(_HOLD_RE.search(text))
    if glove: warn("提示词含手套/护手：手部可能漏检或框偏小，戴手套的指头细节需人眼复核")
    if hold: warn("提示词含握持/遮挡动作：手部可能被道具挡住或被误框，关键点不全时只提示、不硬拒")

    # 1) 预筛报告：参数传入优先；没传则尝试 detail_prescreen。
    report = prescreen if isinstance(prescreen, dict) else None
    if prescreen is None:
        try:
            report = (PRESCREEN_RUN or _default_prescreen)(path)
            if not isinstance(report, dict): warn("结构预筛未返回结果：本次没有预筛手框（降级）")
        except Exception as exc:
            warn("结构预筛失败（%s）：本次没有预筛手框，降级继续" % _short(exc))
    elif not isinstance(prescreen, dict):
        warn("预筛结果格式不认识，已忽略（降级）")
    if isinstance(report, dict) and report.get("skipped"):
        warn("结构预筛跳过（%s）：本次没有预筛手框，按手部缺失软处理" % _short(report.get("skipped")))
        report = None
    if report: sources.append("prescreen")
    size = _size(report.get("size")) if report else None

    # 2) 身体腕点（pose_local 默认 CPU）。失败/缺失只降级，不中断。
    pose = None
    try:
        pose = (POSE_RUN or _default_pose)(path)
        if pose is None: warn("身体腕点复核不可用（pose_local 未返回结果），跳过腕点交叉复核（降级）")
    except Exception as exc:
        warn("身体腕点复核失败（%s），跳过腕点交叉复核（降级，不联网）" % _short(exc))
    wrists = []
    if isinstance(pose, dict):
        wrists = _wrists(pose)
        sources.append("pose")
        if size is None: size = _size([pose.get("width"), pose.get("height")])
    elif pose is not None:
        warn("身体骨架数据格式不认识，跳过腕点交叉复核（降级）")
    if size is None and path and os.path.isfile(path):
        try:
            from PIL import Image
            with Image.open(path) as im: size = _size(im.size)
        except Exception:
            pass

    # 3) 可选 MediaPipe 21 点：本地模型；缺失显式降级，不联网。
    landmarks = None
    try:
        landmarks = (LANDMARK_RUN(path, size) if LANDMARK_RUN is not None
                     else _default_landmarks(path, size, wrists))
        if landmarks is None:
            reason = "已注入后端返回不可用" if LANDMARK_RUN is not None else _landmark_reason()
            warn("MediaPipe 手部21点模型不可用（%s）：已显式降级为预筛+腕点复核，不联网下载" % reason)
    except Exception as exc:
        warn("MediaPipe 手部21点检测失败（%s）：已显式降级，不联网重试" % _short(exc))
    lm_items = None
    if isinstance(landmarks, (list, tuple)):
        lm_items = []
        for entry in landmarks:
            if not isinstance(entry, dict): continue
            box = _box(entry)
            if box is None: continue
            visible = _num(entry.get("visible"), _num(entry.get("present"), 0)) or 0
            total = int(_num(entry.get("total"), 21) or 21)
            lm_items.append({"box": box, "visible": max(0, int(visible)),
                             "total": max(1, total), "score": _num(entry.get("score"), 1.0) or 1.0})
        sources.append("mediapipe")
        if not lm_items: warn("MediaPipe 21点未检出手部（可能戴手套/遮挡/画风漏检），不硬拒")
    elif landmarks is not None:
        warn("MediaPipe 21点结果格式不认识，已忽略（降级）")

    # 4) 预筛手框：强框候选；弱框需腕点佐证。
    strong, weak = [], []
    if report:
        for item in _items(report.get("hands")):
            (weak if item["conf"] < WEAK_CONF else strong).append(item)
        weak += _items(report.get("hands_weak"))
    strong = _dedupe(strong)
    weak = [w for w in _dedupe(weak) if all(_iou(w["box"], s["box"]) < 0.5 for s in strong)]
    candidates = list(strong)
    if weak:
        confs = "、".join("%.2f" % c for c in sorted({round(w["conf"], 2) for w in weak}))
        rescued = [w for w in weak if wrists and _near_wrist(w["box"], wrists)]
        candidates += rescued
        if wrists:
            warn("预筛有 %d 个低置信度弱手框（置信度 %s）：%d 个有身体腕点佐证保留，%d 个离腕点太远按误检忽略"
                 % (len(weak), confs, len(rescued), len(weak) - len(rescued)))
        else:
            warn("预筛有 %d 个低置信度弱手框（置信度 %s）：多半是手臂/膝盖/交叠误检，不计入手数（无腕点佐证）"
                 % (len(weak), confs))
        bump(0.5)
    if lm_items:
        extra = [{"box": lm["box"], "conf": lm["score"], "mp": True} for lm in lm_items
                 if all(_iou(lm["box"], c["box"]) < 0.3 for c in candidates)]
        if extra:
            candidates = _dedupe(candidates + extra)
            warn("MediaPipe 21点补检出 %d 个预筛没有的手框，已纳入复核" % len(extra))
    candidates = _dedupe(candidates)

    # 5) 位置合理性与腕点交叉复核。
    if size is None: warn("缺少图像尺寸，跳过位置合理性检查（降级）")
    boxes = []
    for item in candidates:
        box = item["box"]
        if size is not None:
            width, height = size
            x1, y1, x2, y2 = box
            bw, bh = x2 - x1, y2 - y1
            cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
            if cx < 0 or cx > width or cy < 0 or cy > height:
                warn("手框 %s 中心在画面外：疑似误检，需人眼核实" % box)
                bump(2)
            elif x1 < 0 or y1 < 0 or x2 > width or y2 > height:
                warn("手框 %s 部分超出画面：可能手被裁切，不作硬判" % box)
            ratio = (bw * bh) / float(width * height)
            aspect = max(bw / float(bh), bh / float(bw))
            if ratio < 0.0003:
                warn("手框 %s 过小（占画面 %.3f%%）：疑似碎片/误检" % (box, ratio * 100))
                bump(1)
            elif ratio > 0.35:
                warn("手框 %s 过大（占画面 %.1f%%）：疑似把手臂/躯干当手" % (box, ratio * 100))
                bump(2)
            if aspect > 4.5:
                warn("手框 %s 比例异常细长（%.1f:1），需人眼核实" % (box, aspect))
                bump(1)
        if wrists and not _near_wrist(box, wrists):
            nearest = min(_wrist_dist(w, box) for w in wrists)
            warn("手框 %s 附近没有身体腕点（最近 %.0fpx）：疑似误检，需人眼核实" % (box, nearest))
            bump(2)
        boxes.append(box)

    # 6) 手部缺失/腕点无对应手框：软提示，不硬拒。
    if not boxes:
        if glove or hold:
            warn("未检测到可靠手框：提示词含手套/握持遮挡，按预期遮挡处理，不硬拒")
        else:
            warn("未检测到可靠手框：可能被遮挡/出画/模型漏检，不硬拒，需人眼确认")
            bump(1)
    elif wrists:
        lost = [w for w in wrists if not any(_wrist_dist(w, b) <= _wrist_tol(b) for b in boxes)]
        if lost:
            sides = "、".join(sorted({w["side"] for w in lost}))
            warn("身体腕点（%s）附近未检测到手框：可能被遮挡/出画/漏检，不硬拒" % sides)
            if not (hold or glove): bump(1)

    # 7) MediaPipe 21 点可见度：低覆盖视为握物遮挡/手套/截断，只提示。
    for lm in lm_items or []:
        hit = next((b for b in boxes if _iou(lm["box"], b) >= 0.2
                    or _center_in(lm["box"], b) or _center_in(b, lm["box"])), None)
        if hit is None or lm["visible"] * 10 >= lm["total"] * 6: continue
        if glove or hold:
            warn("手框 %s 的21点仅 %d/%d 可见：提示词含手套/握持遮挡，按遮挡处理，不硬拒"
                 % (hit, lm["visible"], lm["total"]))
        else:
            warn("手框 %s 的21点仅 %d/%d 可见：疑似握物遮挡/戴手套/手被截断，需人眼核实"
                 % (hit, lm["visible"], lm["total"]))
            bump(1)

    penalty = round(max(0.0, min(10.0, penalty)), 1)
    if penalty == int(penalty): penalty = int(penalty)
    return {"boxes": boxes, "warnings": warnings, "penalty": penalty,
            "source": "+".join(sources) if sources else "none"}

if __name__ == "__main__":
    import argparse, json
    parser = argparse.ArgumentParser(description="手部质量检查（预筛+腕点+可选21点）")
    parser.add_argument("image")
    parser.add_argument("--prompt", default="")
    args = parser.parse_args()
    print(json.dumps(inspect_hands(args.image, prompt=args.prompt), ensure_ascii=False))

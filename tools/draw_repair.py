#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SDXL 可选局部修复（库）。

对外只暴露两个函数：
  repair(path, regions, prompt, negative, seed, ckpt, out_dir, deadline)
  suggest_regions(path, people=1)

repair 用 ComfyUI 原生节点做蒙版 inpaint（LoadImage -> ImageToMask ->
VAEEncodeForInpaint -> KSampler -> VAEDecode -> SaveImage），提交走
comfy_flow 已有的租约/台账/等待；生成后用 Python 精确回贴蒙版外原像素，
再做技术分与缺陷前后对比、身份对比，任何一项恶化都回退原图。
不自动重投，每次调用最多提交一次。
"""

import hashlib
import json
import inspect
import math
import os
import re
import shutil
import time
import tempfile
import uuid

KINDS = ("face", "hand", "clothes", "background")
PASS_SCORE = 85.0
MIN_IDENTITY = 0.65
MAX_SUGGEST_AREA_RATIO = 0.45
DEFAULT_NEG = ("worst quality, low quality, bad anatomy, extra fingers, fused fingers, "
               "deformed, watermark, text, signature")
REPAIR_STEPS = 24
REPAIR_CFG = 6.0
REPAIR_SAMPLER = "dpmpp_2m"
REPAIR_SCHEDULER = "karras"


# ---------------------------------------------------------------------------
# 基础校验 / 纯函数
# ---------------------------------------------------------------------------

def _num(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def _norm_box(box, width, height):
    """把像素框规整成 [x1,y1,x2,y2]（左闭右开），越界裁剪；无效返回 None。"""
    if not isinstance(box, (list, tuple)) or len(box) != 4:
        return None
    vals = []
    for v in box:
        if isinstance(v, bool):
            return None
        try:
            f = float(v)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(f):
            return None
        vals.append(int(round(f)))
    x1, y1, x2, y2 = vals
    if x1 > x2:
        x1, x2 = x2, x1
    if y1 > y2:
        y1, y2 = y2, y1
    W, H = int(width), int(height)
    x1 = max(0, min(W, x1))
    x2 = max(0, min(W, x2))
    y1 = max(0, min(H, y1))
    y2 = max(0, min(H, y2))
    if x2 - x1 < 1 or y2 - y1 < 1:
        return None
    return (x1, y1, x2, y2)


def normalize_regions(regions, width, height):
    """过滤非法区域并去重，保留调用方顺序。"""
    out = []
    seen = set()
    if not isinstance(regions, (list, tuple)):
        return out
    for item in regions:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        if not isinstance(kind, str):
            continue
        kind = kind.strip().lower()
        if kind not in KINDS:
            continue
        box = _norm_box(item.get("box"), width, height)
        if not box:
            continue
        key = (kind, box)
        if key in seen:
            continue
        seen.add(key)
        out.append({"kind": kind, "box": list(box)})
    return out


def _pil():
    from PIL import Image, ImageDraw, ImageChops
    return Image, ImageDraw, ImageChops


def mask_for_regions(size, regions):
    """生成 L 蒙版：白=需要重绘，黑=保留原像素。"""
    Image, ImageDraw, _ = _pil()
    W, H = int(size[0]), int(size[1])
    mask = Image.new("L", (W, H), 0)
    draw = ImageDraw.Draw(mask)
    for r in regions:
        x1, y1, x2, y2 = [int(v) for v in r["box"]]
        x1 = max(0, min(W, x1))
        x2 = max(0, min(W, x2))
        y1 = max(0, min(H, y1))
        y2 = max(0, min(H, y2))
        if x2 > x1 and y2 > y1:
            draw.rectangle([x1, y1, x2 - 1, y2 - 1], fill=255)
    return mask


def composite_candidate(original_path, generated_path, regions, out_path):
    """把生成图按蒙版贴回原图：蒙版外用原图像素，并做像素级校验。"""
    Image, _, ImageChops = _pil()
    with Image.open(original_path) as im:
        orig = im.convert("RGB")
    with Image.open(generated_path) as im:
        gen = im.convert("RGB")
    if gen.size != orig.size:
        gen = gen.resize(orig.size, Image.Resampling.LANCZOS)
    mask = mask_for_regions(orig.size, regions)
    result = Image.composite(gen, orig, mask)
    inv = ImageChops.invert(mask)
    outside = ImageChops.multiply(
        ImageChops.difference(result, orig),
        Image.merge("RGB", (inv, inv, inv)))
    if outside.getbbox() is not None:
        raise RuntimeError("蒙版外像素校验失败")
    parent = os.path.dirname(os.path.abspath(out_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    from PIL.PngImagePlugin import PngInfo
    info = PngInfo()
    with Image.open(original_path) as im:
        for key, value in im.text.items():
            info.add_text(key, value)
    info.add_text("dsh_region_patch", _sha256(original_path))
    info.add_text("dsh_region_boxes", json.dumps(regions))
    result.save(out_path, format="PNG", pnginfo=info)
    return out_path


# ---------------------------------------------------------------------------
# ComfyUI 节点图（原生蒙版 inpaint）
# ---------------------------------------------------------------------------

def build_repair_graph(src_name, mask_name, prompt, negative, seed, ckpt_name,
                       steps=REPAIR_STEPS, cfg=REPAIR_CFG, denoise=1.0,
                       filename_prefix="repair/repair"):
    """构造 API 格式节点图，返回 (graph, save_id)。纯字典，便于离线校验。"""
    g = {}
    g["1"] = {"class_type": "CheckpointLoaderSimple",
              "inputs": {"ckpt_name": str(ckpt_name)}}
    g["2"] = {"class_type": "CLIPTextEncode",
              "inputs": {"text": str(prompt), "clip": ["1", 1]}}
    g["3"] = {"class_type": "CLIPTextEncode",
              "inputs": {"text": str(negative or ""), "clip": ["1", 1]}}
    g["4"] = {"class_type": "LoadImage",
              "inputs": {"image": str(src_name)}}
    g["5"] = {"class_type": "LoadImage",
              "inputs": {"image": str(mask_name)}}
    g["6"] = {"class_type": "ImageToMask",
              "inputs": {"image": ["5", 0], "channel": "red"}}
    g["7"] = {"class_type": "VAEEncodeForInpaint",
              "inputs": {"pixels": ["4", 0], "vae": ["1", 2], "mask": ["6", 0],
                         "grow_mask_by": 8}}
    g["8"] = {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0],
                         "latent_image": ["7", 0], "seed": int(seed),
                         "steps": int(steps), "cfg": float(cfg),
                         "sampler_name": REPAIR_SAMPLER, "scheduler": REPAIR_SCHEDULER,
                         "denoise": float(denoise)}}
    g["9"] = {"class_type": "VAEDecode",
              "inputs": {"samples": ["8", 0], "vae": ["1", 2]}}
    g["10"] = {"class_type": "SaveImage",
               "inputs": {"images": ["9", 0], "filename_prefix": str(filename_prefix)}}
    return g, "10"


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------

def _load_flow():
    import importlib
    return importlib.import_module("comfy_flow")


def _load_qa():
    import importlib
    return importlib.import_module("qa")


def _remaining(deadline):
    """兼容 monotonic 与 epoch 秒两种 deadline；None 表示不给限制。"""
    if deadline is None:
        return 600.0
    try:
        d = float(deadline)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(d):
        return None
    now_m = time.monotonic()
    now_e = time.time()
    if abs(d - now_m) <= abs(d - now_e):
        return d - now_m
    return d - now_e


def _sha256(path):
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""


def _remove_file(path):
    if path:
        try:
            if os.path.exists(path):
                os.remove(path)
        except OSError:
            pass


def _resolve_ckpt(flow, ckpt):
    fn = getattr(flow, "resolve_ckpt", None)
    if callable(fn):
        if ckpt:
            name = fn(ckpt)
        else:
            name = fn()
        if name:
            return name
    if ckpt:
        return ckpt
    raise RuntimeError("没有可用的 SDXL 底模（ckpt 未指定且解析不到）")


def _upload(flow, path):
    fn = getattr(flow, "upload", None)
    if callable(fn):
        return fn(path)
    return os.path.basename(path)


def _call_supported(fn, args, kwargs):
    """按函数签名过滤关键字参数后只调用一次，避免用 TypeError 试探导致重复提交。"""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return fn(*args, **kwargs)
    params = sig.parameters
    if not any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        kwargs = {k: v for k, v in kwargs.items() if k in params}
    return fn(*args, **kwargs)


def _submit_repair(flow, graph, save_id, remaining, stage_dir, seed):
    """优先走 comfy_flow.submit（含租约/台账/等待）；否则用其原语兜底。"""
    submit = getattr(flow, "submit", None)
    if callable(submit):
        return _call_supported(submit, (graph, save_id), {
            "timeout": remaining, "out_dir": stage_dir, "engine": "repair",
            "base": "illustrious", "seed": seed, "timing": {},
        })
    reconcile = getattr(flow, "_reconcile_for_submit", None)
    if callable(reconcile):
        try:
            reconcile(getattr(flow, "COMFY", None), {})
        except Exception:
            pass
    deadline = time.monotonic() + max(0.0, float(remaining))
    with flow.draw_lease("repair", remaining, deadline=deadline):
        payload = flow.prompt_payload(graph, uuid.uuid4().hex)
        resp = flow._json("/prompt", payload, timeout=min(60.0, max(1.0, float(remaining))))
        pid = resp.get("prompt_id") if isinstance(resp, dict) else None
        if not pid:
            raise RuntimeError("ComfyUI 没返回 prompt_id")
        got, _status = flow.wait_for_images(flow._json, pid, [save_id], deadline)
        return [flow._download(img, stage_dir) for img in got]


def _qa_fish(qa, path):
    fn = getattr(qa, "fish", None)
    if not callable(fn):
        return {"error": "qa.fish 不可用"}
    try:
        res = fn(path)
    except Exception as e:
        return {"error": str(e) or e.__class__.__name__}
    return res if isinstance(res, dict) else {"error": "qa.fish 返回无效"}


def _high_defects(report):
    out = []
    for item in (report or {}).get("diagnostics") or []:
        if not isinstance(item, dict):
            continue
        if str(item.get("severity") or "").lower() != "high":
            continue
        out.append((str(item.get("code") or ""), str(item.get("message") or "")))
    return out


def _issues(report):
    out = []
    for item in (report or {}).get("issues") or []:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, dict):
            out.append(str(item.get("message") or item.get("code") or item))
        elif item is not None:
            out.append(str(item))
    return out


def _compare_quality(before, after):
    """技术分与缺陷前后对比；返回 (ok, reason)。"""
    b = before or {}
    a = after or {}
    if a.get("error"):
        return False, "修复后技术检查失败：%s" % a.get("error")
    score_b = _num(b.get("score"))
    score_a = _num(a.get("score"))
    if score_a is None:
        return False, "修复后没拿到技术分"
    if score_a < PASS_SCORE:
        return False, "修复后技术分 %.1f < %.0f" % (score_a, PASS_SCORE)
    if score_b is not None and score_a + 1e-9 < score_b:
        return False, "修复后技术分下降 %.1f -> %.1f" % (score_b, score_a)
    before_high = _high_defects(b)
    after_high = _high_defects(a)
    new_high = [d for d in after_high if d not in before_high]
    if new_high:
        return False, "修复后新增硬缺陷：%s" % (new_high[0][1] or new_high[0][0] or "未知")
    if after_high:
        return False, "修复后仍有硬缺陷：%s" % (after_high[0][1] or after_high[0][0] or "未知")
    before_issues = _issues(b)
    new_issues = [x for x in _issues(a) if x not in before_issues]
    if new_issues:
        return False, "修复后新增缺陷：%s" % new_issues[0]
    sb = ("%.1f" % score_b) if score_b is not None else "-"
    return True, "技术分 %s -> %.1f，无新增缺陷" % (sb, score_a)


def _check_identity(qa, src, gen):
    fn = getattr(qa, "run_identity", None)
    if not callable(fn):
        return False, "身份检查不可用"
    try:
        ident = fn(src, gen)
    except TypeError:
        try:
            ident = fn(src=src, gen=gen)
        except Exception as e:
            return False, "身份检查失败：%s" % (str(e) or e.__class__.__name__)
    except Exception as e:
        return False, "身份检查失败：%s" % (str(e) or e.__class__.__name__)
    if not isinstance(ident, dict):
        return False, "身份检查没有返回结果"
    if ident.get("available") is False:
        return False, "身份检查不可用：%s" % (ident.get("note") or ident.get("reasons") or "无结果")
    reasons = []
    warns = []
    apply = getattr(qa, "apply_identity", None)
    if callable(apply):
        try:
            verdict = apply("PASS", reasons, warns, ident, MIN_IDENTITY)
        except TypeError:
            verdict = apply("PASS", reasons, warns, ident)
        if verdict != "PASS":
            detail = "；".join(str(x) for x in reasons) or str(verdict)
            return False, "身份对比未通过：%s" % detail
    iv = str(ident.get("verdict") or "").upper()
    score = _num(ident.get("identity"))
    if iv in ("DIFFERENT", "UNKNOWN", "NO_FACE"):
        return False, "身份对比未通过：verdict=%s similarity=%s" % (iv, score)
    if score is not None and score < MIN_IDENTITY:
        return False, "身份相似度 %.4f 低于 %.2f" % (score, MIN_IDENTITY)
    if score is None and iv not in ("KEEP", "WARN"):
        return False, "身份对比无法确认：verdict=%s" % (iv or "UNKNOWN")
    return True, "身份相似度 %s（%s）" % (("%.4f" % score) if score is not None else "N/A", iv or "-")


# ---------------------------------------------------------------------------
# repair
# ---------------------------------------------------------------------------

def repair(path, regions, prompt, negative=None, seed=0, ckpt=None, out_dir=None, deadline=None,
           before_check=None):
    """可选局部修复。返回 {"path", "accepted", "reason"}；未通过返回原图。"""
    original = path
    try:
        return _repair_impl(original, regions, prompt, negative, seed, ckpt, out_dir, deadline,
                            before_check=before_check)
    except Exception as e:
        return {"path": original, "accepted": False,
                "reason": "修复失败：%s" % (str(e) or e.__class__.__name__)}


def _repair_impl(path, regions, prompt, negative, seed, ckpt, out_dir, deadline, before_check=None):
    original = path
    if not isinstance(path, str) or not os.path.isfile(path):
        return {"path": original, "accepted": False, "reason": "原图不存在"}
    try:
        Image, _, _ = _pil()
        with Image.open(path) as im:
            width, height = im.size
            metadata = dict(getattr(im, 'text', {}))
    except Exception as e:
        return {"path": original, "accepted": False,
                "reason": "原图无法读取：%s" % (str(e) or e.__class__.__name__)}
    norm = normalize_regions(regions, width, height)
    if not norm:
        return {"path": original, "accepted": False, "reason": "没有有效的修复区域"}
    if not isinstance(prompt, str) or not prompt.strip():
        return {"path": original, "accepted": False, "reason": "缺少修复提示词"}
    try:
        seed_val = 0 if seed is None else int(seed)
    except (TypeError, ValueError):
        return {"path": original, "accepted": False, "reason": "seed 无效"}
    rem = _remaining(deadline)
    if rem is None:
        return {"path": original, "accepted": False, "reason": "deadline 无效"}
    if rem <= 0:
        return {"path": original, "accepted": False, "reason": "已超过截止时间，未提交修复任务"}
    neg = negative if isinstance(negative, str) and negative.strip() else DEFAULT_NEG
    out_dir_abs = os.path.abspath(out_dir) if out_dir else os.path.join(
        os.path.dirname(os.path.abspath(path)), "repair")
    try:
        os.makedirs(out_dir_abs, exist_ok=True)
    except OSError as e:
        return {"path": original, "accepted": False, "reason": "无法创建输出目录：%s" % e}
    try:
        qa = _load_qa()
        flow = _load_flow()
    except Exception as e:
        return {"path": original, "accepted": False,
                "reason": "依赖模块不可用：%s" % (str(e) or e.__class__.__name__)}
    sha_before = _sha256(path)
    before_fish = before_check if isinstance(before_check, dict) and _num(before_check.get("score")) is not None else _qa_fish(qa, path)

    work = None
    candidate = None
    state = {"candidate": None}
    try:
        work = tempfile.mkdtemp(prefix=".repair-", dir=out_dir_abs)
        mask_path = os.path.join(work, "mask.png")
        mask_for_regions((width, height), norm).convert("RGB").save(mask_path, format="PNG")
        src_name = _upload(flow, path)
        ckpt_name = _resolve_ckpt(flow, ckpt)
        if metadata.get("dsh_engine") == "hq2":
            from draw_hand import hand_graph, patch_layout, plan
            if metadata.get("dsh_region_patch") or metadata.get("dsh_hand_patch"):
                raise ValueError("已经局修过，保留原图")
            boxes = [r["box"] for r in norm]
            layout = patch_layout(boxes, (width, height))
            original_graph = json.loads(metadata["prompt"])
            layers = [{k:n["inputs"][k] for k in ("lora_name", "strength_model", "strength_clip")}
                      for n in original_graph.values() if n["class_type"] == "LoraLoader"]
            if any(r["kind"] == "hand" for r in norm):
                p = qa.prescreen(path, want_faces=qa.expected_faces(path))
                hands = [r["box"] for r in norm if r["kind"] == "hand"]
                faces = [f["box"] for f in p.get("faces", [])]
                plan({"handBoxes": hands, "faceBoxes": faces}, (width, height), "both")
                if qa.hand_box_conflict(prompt, (width,height), hands):
                    raise ValueError("修复区域和目标手位不一致")
            graph, save_id = hand_graph(src_name, layout, ckpt_name, layers, prompt,
                                        seed_val, .5, negative=neg)
            graph[save_id]["inputs"]["filename_prefix"] = "repair/patch"
        else:
            mask_name = _upload(flow, mask_path)
            graph, save_id = build_repair_graph(src_name, mask_name, prompt, neg, seed_val, ckpt_name)
        remaining = _remaining(deadline)
        if remaining is None or remaining <= 0:
            return {"path": original, "accepted": False, "reason": "已超过截止时间，未提交修复任务"}
        raw_dir = os.path.join(work, "raw")
        files = _submit_repair(flow, graph, save_id, remaining, raw_dir, seed_val)
        if isinstance(files, str):
            files = [files]
        files = [f for f in (files or []) if isinstance(f, str) and os.path.exists(f)]
        if not files:
            return {"path": original, "accepted": False, "reason": "修复任务没有产出图片"}
        if _remaining(deadline) is not None and _remaining(deadline) <= 0:
            return {"path": original, "accepted": False, "reason": "修复超时，已回退原图"}
        candidate = os.path.join(
            out_dir_abs, "repair_%s_%s.png" % (
                re.sub(r"[^A-Za-z0-9._-]", "_", os.path.splitext(os.path.basename(path))[0]),
                uuid.uuid4().hex[:10]))
        try:
            composite_candidate(path, files[0], norm, candidate)
        except Exception as e:
            _remove_file(candidate)
            candidate = None
            return {"path": original, "accepted": False,
                    "reason": "合成失败：%s" % (str(e) or e.__class__.__name__)}
        state["candidate"] = candidate
        if sha_before and _sha256(path) != sha_before:
            _remove_file(candidate)
            state["candidate"] = None
            candidate = None
            return {"path": original, "accepted": False, "reason": "原图被改动，已回退原图"}
        after_fish = _qa_fish(qa, candidate)
        ok, qreason = _compare_quality(before_fish, after_fish)
        if not ok:
            _remove_file(candidate)
            state["candidate"] = None
            candidate = None
            return {"path": original, "accepted": False, "reason": qreason}
        iok, ireason = _check_identity(qa, path, candidate)
        if not iok:
            _remove_file(candidate)
            state["candidate"] = None
            candidate = None
            return {"path": original, "accepted": False, "reason": ireason}
        state["candidate"] = None
        return {"path": os.path.abspath(candidate), "accepted": True,
                "reason": "%s；%s" % (qreason, ireason)}
    except Exception:
        c = state.get("candidate")
        _remove_file(c)
        raise
    finally:
        if work:
            shutil.rmtree(work, ignore_errors=True)


# ---------------------------------------------------------------------------
# suggest_regions
# ---------------------------------------------------------------------------

_KIND_WORDS = (
    ("hand", ("hand", "hands", "finger", "fingers", "手", "手部", "手指")),
    ("face", ("face", "faces", "portrait", "eye", "eyes", "脸", "脸部", "面部", "五官", "眼睛")),
    ("clothes", ("clothes", "clothing", "outfit", "garment", "dress", "shirt", "skirt",
                 "服装", "衣服", "衣物", "裙子", "上衣", "外套")),
    ("background", ("background", "backdrop", "bg", "背景", "布景")),
)


def _word_hit(text, word):
    if re.search(r"[a-z]", word):
        return re.search(r"(?<![a-z])%s(?![a-z])" % re.escape(word), text) is not None
    return word in text


def _text_kind(text):
    low = str(text or "").lower()
    for kind, words in _KIND_WORDS:
        for w in words:
            if _word_hit(low, w):
                return kind
    return None


def _diag_kind(item):
    for key in ("kind", "region", "target", "area"):
        v = item.get(key)
        if isinstance(v, str) and v.strip():
            low = v.strip().lower()
            if low in KINDS:
                return low
            k = _text_kind(low)
            if k:
                return k
    text = " ".join(str(item.get(k) or "") for k in ("code", "message", "category", "name"))
    return _text_kind(text)


def _iou(a, b):
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if not inter:
        return 0.0
    ua = (ax2 - ax1) * (ay2 - ay1) + (bx2 - bx1) * (by2 - by1) - inter
    return inter / ua if ua else 0.0


def _add_suggestion(regions, kind, box, pad, W, H, reason, conf=None):
    nb = _norm_box(box, W, H)
    if not nb:
        return
    x1, y1, x2, y2 = nb
    pw = max(1.0, float(x2 - x1)) * pad
    ph = max(1.0, float(y2 - y1)) * pad
    nb2 = _norm_box((x1 - pw, y1 - ph, x2 + pw, y2 + ph), W, H)
    if not nb2:
        return
    w = nb2[2] - nb2[0]
    h = nb2[3] - nb2[1]
    if w < 8 or h < 8:
        return
    if w * h > MAX_SUGGEST_AREA_RATIO * W * H:
        return
    for r in regions:
        if r.get("kind") == kind and _iou(r["box"], nb2) >= 0.6:
            return
    item = {"kind": kind, "box": list(nb2), "reason": str(reason)}
    if conf is not None:
        try:
            item["confidence"] = round(float(conf), 3)
        except (TypeError, ValueError):
            pass
    regions.append(item)


def _prescreen_data(qa, path, people):
    data = None
    if qa is not None and callable(getattr(qa, "prescreen", None)):
        try:
            data = qa.prescreen(path, want_faces=people)
        except TypeError:
            try:
                data = qa.prescreen(path)
            except Exception:
                data = None
        except Exception:
            data = None
    if not isinstance(data, dict) or data.get("skipped") or not isinstance(data.get("faces"), list):
        try:
            import detail_prescreen
            fn = getattr(detail_prescreen, "run", None)
            if callable(fn):
                alt = None
                try:
                    alt = fn(path, conf=0.35, hand_conf=0.5, faces=people)
                except TypeError:
                    try:
                        alt = fn(path)
                    except Exception:
                        alt = None
                except Exception:
                    alt = None
                if isinstance(alt, dict) and not alt.get("skipped") and isinstance(alt.get("faces"), list):
                    data = alt
        except Exception:
            pass
    if not isinstance(data, dict) or data.get("skipped"):
        return None
    return data


def _valid_det(item):
    if not isinstance(item, dict):
        return False
    box = item.get("box")
    if not isinstance(box, (list, tuple)) or len(box) != 4:
        return False
    conf = item.get("conf", 1.0)
    try:
        conf = float(conf)
    except (TypeError, ValueError):
        return False
    if not math.isfinite(conf) or conf < 0.0:
        return False
    return True


def _det_conf(item):
    try:
        return float(item.get("conf", 1.0))
    except (TypeError, ValueError):
        return 1.0


def _localized_blur(path, box):
    """Require detail in the surrounding patch and very little inside the ROI."""
    import numpy as np
    Image, _, _ = _pil()
    x,y,r,b = map(int, box)
    w,h = r-x,b-y
    if min(w,h) < 48:
        return False
    with Image.open(path) as im:
        a = np.asarray(im.convert('L'), dtype=np.float32)
    delta = np.abs(a[1:-1,1:-1]*4 - a[:-2,1:-1] - a[2:,1:-1]
                   - a[1:-1,:-2] - a[1:-1,2:])
    core = delta[y+h//8:b-h//8,x+w//8:r-w//8]
    around = delta[max(0,y-h//2):b+h//2,max(0,x-w//2):r+w//2]
    return bool(core.size and around.size and np.percentile(around,95) > 20
                and np.percentile(core,95) < 4)


def suggest_regions(path, people=1, *, defects_only=False):
    """只返回有检测/缺陷依据、且适合局部修复的区域建议。"""
    try:
        Image, _, _ = _pil()
        with Image.open(path) as im:
            W, H = im.size
    except Exception:
        return []
    try:
        expected = int(people)
    except (TypeError, ValueError):
        expected = 1
    if expected < 1:
        expected = 1
    try:
        qa = _load_qa()
    except Exception:
        qa = None
    regions = []
    data = _prescreen_data(qa, path, expected)
    if isinstance(data, dict):
        faces = [f for f in (data.get("faces") or [])
                 if _valid_det(f) and _det_conf(f) >= 0.35]
        faces.sort(key=lambda d: -_det_conf(d))
        if faces and len(faces) <= expected:
            for f in faces:
                if defects_only and not _localized_blur(path, f["box"]):
                    continue
                _add_suggestion(regions, "face", f.get("box"), 0.15, W, H,
                                "检测到人脸（conf=%.2f），面部细节适合局部重绘" % _det_conf(f),
                                _det_conf(f))
        hands = [h for h in (data.get("hands") or [])
                 if _valid_det(h) and _det_conf(h) >= 0.5]
        hands.sort(key=lambda d: -_det_conf(d))
        if hands and len(hands) <= expected * 2:
            for h in hands:
                if defects_only and not _localized_blur(path, h["box"]):
                    continue
                _add_suggestion(regions, "hand", h.get("box"), 0.18, W, H,
                                "检测到高置信度手部（conf=%.2f），手指粘连适合局部重绘" % _det_conf(h),
                                _det_conf(h))
    fish = None
    if qa is not None and callable(getattr(qa, "fish", None)):
        try:
            fish = qa.fish(path)
        except Exception:
            fish = None
    if isinstance(fish, dict):
        for coll in ("diagnostics", "issues"):
            for item in fish.get(coll) or []:
                if not isinstance(item, dict):
                    continue
                kind = _diag_kind(item)
                if not kind:
                    continue
                box = item.get("box") or item.get("bbox")
                if not box:
                    continue
                reason = str(item.get("message") or item.get("code") or "检测到局部缺陷")
                _add_suggestion(regions, kind, box, 0.08, W, H, reason, None)
    return regions[:1] if defects_only else regions

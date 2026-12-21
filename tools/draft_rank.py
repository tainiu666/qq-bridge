# -*- coding: utf-8 -*-
"""草稿初筛排序：本地预筛 + 主体构图 + 光影色彩清晰度 + 人物数量意图。

evaluate(path, score, people=1, identity_src=None, pose_src=None, prompt='')
返回可 JSON 序列化的字典：
  - total: 0..100 综合分
  - reject: 是否硬淘汰（多脸/多手/脸被裁切等明确缺陷）
  - reasons: 淘汰原因列表
  - warnings: 不淘汰的提示列表
  - dimensions: detail / composition / quality / people 四维明细
  - identity / pose: 预留字段，当前不做加分（由主会话后续接入）

rank(rows): rows 为 evaluate() 结果列表，返回按 total 降序的原始索引，
自动排除 reject 与无效行，分数相同保持原顺序。

预筛复用 qa.prescreen（因此共享 qa._PRESCREEN_CACHE）。检测失败、找不到
检测器、图片读不出来时一律安全降级：不因此判 reject，分数回退到中性值。
缺手/未检测到手不当作缺陷（手被遮挡或出画属正常）。
"""
from __future__ import annotations

import math
import os
import re
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

def _load_qa():
    try:
        import qa
        return qa
    except ImportError:
        return None


qa = _load_qa()  # 复用 qa.prescreen 及其 _PRESCREEN_CACHE；不可用时仍可独立降级运行

WEIGHTS = {
    "detail": 0.30,
    "composition": 0.25,
    "quality": 0.30,
    "people": 0.15,
}

_PRESCREEN_CONF = 0.35
_HAND_CONF = 0.5
_FACE_EDGE_MARGIN = 0.015
_HAND_LIMIT_UNKNOWN = 2

_EN_NUM_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
                 "seven": 7, "eight": 8, "nine": 9, "ten": 10}
_EN_PEOPLE_NOUNS = (
    r"adults?|people|persons?|girls?|boys?|women|woman|men|man|children|child|kids?|friends?|"
    r"travel(?:l)?ers?|tourists?|students?|characters?|figures?|models?|ladies|lady|"
    r"gentlemen|guys?|siblings?"
)
_CN_NUM_WORDS = {"一": 1, "二": 2, "两": 2, "俩": 2, "三": 3, "四": 4, "五": 5,
                 "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}
_CN_PEOPLE_NOUNS = (
    r"人|女孩|男孩|女性|男性|少女|少年|儿童|孩子|小孩|朋友|旅客|游客|乘客|学生|角色|模特|"
    r"情侣|夫妻|姐妹|兄弟|姑娘|女生|男生|女子|男子|女人|男人|成年人|成人|大人|女士|男士|小姐姐|小哥哥"
)


def _clamp(value, lo=0.0, hi=100.0):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return lo
    if not math.isfinite(value):
        return lo
    return max(lo, min(hi, value))


def _to_float(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, dict):
        value = value.get("score", value.get("check"))
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _norm_tech_score(value):
    """把上游技术分统一到 0..100；0..1 的小数按比例换算；无效返回 None。"""
    v = _to_float(value)
    if v is None:
        return None
    if 0.0 < v <= 1.0:
        v *= 100.0
    return _clamp(v)


def _positive_int(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        value = int(value)
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _canon_en_person(noun):
    special = {"women": "woman", "men": "man", "people": "person", "persons": "person",
               "children": "child", "ladies": "lady", "gentlemen": "gentleman"}
    if noun in special:
        return special[noun]
    return noun[:-1] if noun.endswith("s") and not noun.endswith("ss") else noun


def _people_total(counts):
    def group(*labels):
        return max((counts.get(key, 0) for key in labels), default=0)

    total = max(max(counts.values(), default=0),
                group("adult", "成年人", "成人", "大人") + group("child", "kid", "儿童", "孩子", "小孩"),
                group("woman", "lady", "女性", "女人", "女子", "女士") +
                group("man", "gentleman", "男性", "男人", "男子", "男士") +
                group("girl", "女孩", "少女", "女生") + group("boy", "男孩", "少年", "男生"))
    return min(6, total) if total else None


def people_from_prompt(prompt):
    """从提示词推断明确人数；推不出来返回 None。规则与 qa.expected_faces 对齐。"""
    text = str(prompt or "").strip()
    if not text:
        return None
    t = text.casefold()
    t = re.sub(r"第[一二三四五六七八九十\d]+(?:个|位|名)?", "", t)
    t = re.sub(r"成年(?=女性|男性|男士|女士)", "", t)

    en_nouns = getattr(qa, "_EN_PEOPLE_NOUNS", _EN_PEOPLE_NOUNS) if qa is not None else _EN_PEOPLE_NOUNS
    en_words = getattr(qa, "_EN_NUM_WORDS", _EN_NUM_WORDS) if qa is not None else _EN_NUM_WORDS
    cn_nouns = getattr(qa, "_CN_PEOPLE_NOUNS", _CN_PEOPLE_NOUNS) if qa is not None else _CN_PEOPLE_NOUNS
    cn_words = getattr(qa, "_CN_NUM_WORDS", _CN_NUM_WORDS) if qa is not None else _CN_NUM_WORDS
    total_fn = getattr(qa, "_people_total", _people_total) if qa is not None else _people_total
    canon_fn = getattr(qa, "_canon_en_person", _canon_en_person) if qa is not None else _canon_en_person

    tags = {}
    for m in re.finditer(r"(?<![\d.])(\d{1,2})\s*(" + en_nouns + r")\b", t):
        n = int(m.group(1))
        if n:
            noun = canon_fn(m.group(2))
            tags[noun] = max(tags.get(noun, 0), n)
    total = total_fn(tags)
    if total is not None:
        return total

    counts = {}
    if re.search(r"一男一女|一女一男|一位.{1,30}另一位", t):
        counts["人"] = 2
    for m in re.finditer(r"\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(" + en_nouns + r")\b", t):
        noun = canon_fn(m.group(2))
        counts[noun] = max(counts.get(noun, 0), en_words[m.group(1)])
    cn = r"(" + cn_nouns + r")"
    for m in re.finditer(r"([一二两俩三四五六七八九十])\s*(?:(?:个|位|名)\s*" + cn + r"|" + cn + r"|(?P<bare_wei>位))", t):
        noun = m.group(2) or m.group(3)
        key = noun or m.group("bare_wei")
        counts[key] = max(counts.get(key, 0), cn_words[m.group(1)])
    for m in re.finditer(r"(?<![\d.])(\d{1,2})\s*(?:(?:个|位|名)\s*" + cn + r"|" + cn + r"|(?P<bare_wei>位))", t):
        noun = m.group(2) or m.group(3)
        key = noun or m.group("bare_wei")
        counts[key] = max(counts.get(key, 0), int(m.group(1)))
    total = total_fn(counts)
    if total is not None:
        return total

    if re.search(r"多人|群像|一群人|众人|人群|group of", t):
        return None
    if re.search(r"一对(?:情侣|恋人|夫妻|璧人|新人|伴侣|男女|好朋友|朋友|搭档|双胞胎|人(?!耳|眼|手|脚))", t):
        return 2
    for words, count in ((("双人", "情侣", "夫妻", "并肩", "同框", "合照"), 2),
                         (("三人", "三个人", "三位"), 3),
                         (("单人", "独自"), 1)):
        if any(word in t for word in words):
            return count
    if re.search(r"\b(couple|two[- ]shot|two people|both of them|duo)\b", t):
        return 2
    if (re.search(r"(?:^|[,，;；。\n])\s*solo\s*(?=$|[,，;；。\n])", t)
            and not re.search(r"\bno (?:humans?|people)\b|无人场景", t)):
        return 1
    return None


def _crop_intent(prompt):
    text = str(prompt or "")
    if qa is not None and hasattr(qa, "crop_intent"):
        try:
            return bool(qa.crop_intent(text))
        except Exception:
            pass
    return bool(re.search(r"crop|close[- ]?up|portrait|特写|裁切|近景", text, re.I))


def _box(item):
    if not isinstance(item, dict):
        return None
    b = item.get("box")
    if not isinstance(b, (list, tuple)) or len(b) < 4:
        return None
    try:
        x1, y1, x2, y2 = [float(v) for v in b[:4]]
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (x1, y1, x2, y2)):
        return None
    if x2 < x1:
        x1, x2 = x2, x1
    if y2 < y1:
        y1, y2 = y2, y1
    return x1, y1, x2, y2


def _face_boxes(p):
    out = []
    for f in p.get("faces") or []:
        b = _box(f)
        if b:
            out.append({"box": b, "conf": _to_float(f.get("conf"))})
    return out


def _hand_boxes(p, min_conf=_HAND_CONF):
    out = []
    for h in p.get("hands") or []:
        b = _box(h)
        if not b:
            continue
        conf = _to_float(h.get("conf"))
        if conf is not None and conf < min_conf:
            continue
        out.append({"box": b, "conf": conf})
    return out


def _get_prescreen(path, want_faces):
    """调用 qa.prescreen 以共享 qa 的预筛缓存；任何异常都转成 skipped 结构。"""
    if qa is None:
        return {"skipped": "qa 模块不可用"}
    old_disabled = None
    changed = False
    try:
        # 本目录没有 qa_worker.py 时不要尝试拉起常驻 worker（会白等并可能起外部进程）
        worker_file = os.path.join(getattr(qa, "ROOT", _HERE), "tools", "qa_worker.py")
        state = getattr(qa, "_WORKER_STATE", None)
        if not os.path.exists(worker_file) and isinstance(state, dict):
            old_disabled = state.get("disabled")
            state["disabled"] = True
            changed = True
        return qa.prescreen(path, _PRESCREEN_CONF, want_faces, 0)
    except Exception as exc:  # 检测失败安全降级
        return {"skipped": "预筛异常：%s" % str(exc)[:160]}
    finally:
        if changed and isinstance(state, dict):
            state["disabled"] = old_disabled


def _prescreen_available(p):
    return (isinstance(p, dict) and not p.get("skipped")
            and isinstance(p.get("faces"), list) and isinstance(p.get("hands"), list))


def _image_metrics(path):
    """本地光影/色彩/清晰度指标；PIL/numpy 缺失或读图失败返回 None。"""
    try:
        from PIL import Image, ImageFilter, ImageStat
    except Exception:
        return None
    try:
        with Image.open(path) as im0:
            im = im0.convert("RGB")
            w, h = im.size
            if w <= 0 or h <= 0:
                return None
            work = im.copy()
            if max(w, h) > 1024:
                work.thumbnail((1024, 1024))
            try:
                import numpy as np
            except Exception:
                np = None
            if np is not None:
                arr = np.asarray(work, dtype=np.float32)
                r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
                luma = 0.299 * r + 0.587 * g + 0.114 * b
                brightness = float(luma.mean() / 255.0)
                contrast = float(luma.std() / 255.0)
                mx = arr.max(axis=2)
                mn = arr.min(axis=2)
                sat = (mx - mn) / (mx + 1e-6)
                saturation = float(sat.mean())
                rg = r - g
                yb = 0.5 * (r + g) - b
                colorfulness = float(math.sqrt(float(rg.std()) ** 2 + float(yb.std()) ** 2)
                                     + 0.3 * math.sqrt(float(rg.mean()) ** 2 + float(yb.mean()) ** 2))
                if luma.shape[0] >= 3 and luma.shape[1] >= 3:
                    lap = (4.0 * luma[1:-1, 1:-1] - luma[:-2, 1:-1] - luma[2:, 1:-1]
                           - luma[1:-1, :-2] - luma[1:-1, 2:])
                    sharp_var = float(lap.var())
                else:
                    sharp_var = 0.0
            else:
                gray = work.convert("L")
                stat = ImageStat.Stat(gray)
                brightness = float(stat.mean[0] / 255.0)
                contrast = float(stat.stddev[0] / 255.0)
                hsv = work.convert("HSV")
                saturation = float(ImageStat.Stat(hsv).mean[1] / 255.0)
                colorfulness = saturation * 100.0
                edges = gray.filter(ImageFilter.FIND_EDGES)
                sharp_var = float(ImageStat.Stat(edges).var[0]) if hasattr(ImageStat.Stat(edges), "var") else float(ImageStat.Stat(edges).stddev[0] ** 2)
    except Exception:
        return None

    sharp_score = _clamp(100.0 * min(1.0, math.log1p(max(0.0, sharp_var)) / math.log1p(800.0)))
    if 0.38 <= brightness <= 0.72:
        bright_score = 100.0
    elif brightness < 0.38:
        bright_score = _clamp(100.0 - (0.38 - brightness) * 220.0)
    else:
        bright_score = _clamp(100.0 - (brightness - 0.72) * 250.0)
    contrast_score = _clamp(100.0 * contrast / 0.20)
    if 0.08 <= saturation <= 0.65:
        sat_score = 100.0
    elif saturation < 0.08:
        sat_score = _clamp(40.0 + 60.0 * saturation / 0.08)
    else:
        sat_score = _clamp(100.0 - (saturation - 0.65) * 150.0, 40.0, 100.0)
    colorfulness_score = _clamp(100.0 * colorfulness / 55.0)
    color_score = 0.6 * sat_score + 0.4 * colorfulness_score
    res_score = 100.0 if min(w, h) >= 512 else _clamp(100.0 * min(w, h) / 512.0, 20.0, 100.0)
    local = (0.36 * sharp_score + 0.18 * bright_score + 0.18 * contrast_score
             + 0.18 * color_score + 0.10 * res_score)
    return {
        "width": int(w), "height": int(h),
        "megapixels": round(w * h / 1000000.0, 3),
        "sharpness": round(sharp_var, 3),
        "brightness": round(brightness, 4),
        "contrast": round(contrast, 4),
        "saturation": round(saturation, 4),
        "colorfulness": round(colorfulness, 3),
        "scores": {
            "sharpness": round(sharp_score, 2),
            "brightness": round(bright_score, 2),
            "contrast": round(contrast_score, 2),
            "color": round(color_score, 2),
            "resolution": round(res_score, 2),
            "local": round(local, 2),
        },
    }


def evaluate(path, score, people=1, identity_src=None, pose_src=None, prompt=''):
    """评估一张草稿图，返回可 JSON 序列化的排序字典。"""
    path = "" if path is None else str(path)
    reasons = []
    warnings = []
    prompt_text = "" if prompt is None else str(prompt)

    # ---- 人数意图：提示词里明确的数字优先，其次参数 people，再退到 PNG 元数据 ----
    given_people = _positive_int(people)
    prompt_count = people_from_prompt(prompt_text)
    source = "unknown"
    desired = None
    if prompt_count is not None:
        desired = prompt_count
        source = "prompt"
    elif given_people is not None:
        desired = given_people
        source = "argument"
    elif not prompt_text.strip() and qa is not None and hasattr(qa, "expected_faces"):
        try:
            meta_count = _positive_int(qa.expected_faces(path))
            if meta_count is not None:
                desired = meta_count
                source = "metadata"
        except Exception:
            desired = None
    if prompt_count is not None and given_people is not None and prompt_count != given_people:
        warnings.append("人数参数 %d 与提示词人数 %d 不一致，按提示词 %d 人处理"
                        % (given_people, prompt_count, prompt_count))

    # ---- 本地预筛（共享 qa 缓存）与本地画质 ----
    p = _get_prescreen(path, desired)
    available = _prescreen_available(p)
    metrics = _image_metrics(path)
    tech_score = _norm_tech_score(score)

    if available:
        faces = _face_boxes(p)
        hands = _hand_boxes(p, _HAND_CONF)
        size = p.get("size")
        try:
            sw, sh = int(size[0]), int(size[1])
        except Exception:
            sw, sh = 0, 0
        if (sw <= 0 or sh <= 0) and metrics:
            sw, sh = metrics["width"], metrics["height"]
        nf, nh = len(faces), len(hands)
        weak = p.get("hands_weak") if isinstance(p.get("hands_weak"), list) else []
        weak_count = len(weak)
    else:
        faces, hands, sw, sh = [], [], 0, 0
        nf, nh, weak_count = 0, 0, 0
        if isinstance(p, dict) and p.get("skipped"):
            warnings.append("预筛不可用，已安全降级：%s" % str(p.get("skipped"))[:160])
        else:
            warnings.append("预筛结果不完整，已安全降级：跳过手脸结构判定")

    # ---- 构图：最大脸占比 / 贴边裁切 / 偏离中心 ----
    face_ratio = None
    clipped = False
    face_score = None
    if available and faces and sw > 0 and sh > 0:
        big = max(faces, key=lambda z: (z["box"][2] - z["box"][0]) * (z["box"][3] - z["box"][1]))
        x1, y1, x2, y2 = big["box"]
        face_ratio = max(0.0, (x2 - x1) * (y2 - y1)) / float(sw * sh)
        clipped = (x1 <= sw * _FACE_EDGE_MARGIN or y1 <= sh * _FACE_EDGE_MARGIN
                   or x2 >= sw * (1.0 - _FACE_EDGE_MARGIN) or y2 >= sh * (1.0 - _FACE_EDGE_MARGIN))
        if face_ratio >= 0.04:
            face_score = 100.0
        elif face_ratio >= 0.012:
            face_score = 85.0 + 15.0 * (face_ratio - 0.012) / 0.028
        elif face_ratio >= 0.004:
            face_score = 55.0 + 30.0 * (face_ratio - 0.004) / 0.008
        else:
            face_score = _clamp(20.0 + 35.0 * face_ratio / 0.004)
        cx = ((x1 + x2) / 2.0) / sw
        cy = ((y1 + y2) / 2.0) / sh
        dist = math.sqrt((cx - 0.5) ** 2 + (cy - 0.5) ** 2)
        comp_score = _clamp(face_score - 6.0 * min(1.0, dist / 0.5) - (30.0 if clipped else 0.0))
        comp_available = True
    elif available:
        comp_score = 55.0
        comp_available = True
    else:
        comp_score = 60.0
        comp_available = False

    # ---- 细节：多脸 / 多手 / 裁切 / 过小；缺手不罚 ----
    detail_notes = []
    if available:
        detail_score = 100.0
        crop_ok = _crop_intent(prompt_text)
        hand_limit, _multi = ((desired * 2, True) if (isinstance(desired, int) and desired > 1)
                              else (_HAND_LIMIT_UNKNOWN, False))
        if desired is not None:
            if nf > desired:
                detail_score -= 55.0
                detail_notes.append("多脸：检测到 %d 张脸，期望 %d 张" % (nf, desired))
                reasons.append("多脸：检测到 %d 张脸，期望 %d 张" % (nf, desired))
            elif nf == 0:
                detail_score -= 15.0
                detail_notes.append("未检测到脸：可能被遮挡、背身或模型漏检，不据此淘汰")
            elif nf < desired:
                detail_score -= 10.0
                detail_notes.append("脸数 %d 少于期望 %d：可能被裁切/遮挡或漏检" % (nf, desired))
        if nh > hand_limit:
            detail_score -= 45.0
            detail_notes.append("多手：检测到 %d 个高置信度手部候选框（上限 %d）" % (nh, hand_limit))
            reasons.append("多手：检测到 %d 个高置信度手部候选框（上限 %d）" % (nh, hand_limit))
        elif nh == 0:
            detail_notes.append("未检测到手：被遮挡/出框属正常，不扣分也不淘汰")
        elif _multi and nh > 2:
            detail_score -= 5.0
            detail_notes.append("检测到 %d 只手（多人上限 %d），建议人工核对归属" % (nh, hand_limit))
        elif nh > _HAND_LIMIT_UNKNOWN:
            detail_notes.append("检测到 %d 只手，需人工核对指头细节" % nh)
        if clipped:
            if crop_ok:
                detail_score -= 12.0
                detail_notes.append("构图要求特写/裁切：主脸贴边，人工确认主脸没被切坏")
            else:
                detail_score -= 30.0
                detail_notes.append("裁切：最大脸框贴边/疑似被裁")
                reasons.append("裁切：最大脸框贴边/疑似被裁")
        if face_ratio is not None and face_ratio < 0.004:
            detail_score -= 10.0
            detail_notes.append("主体过小：脸只占画面 %.2f%%" % (face_ratio * 100.0))
        if weak_count:
            detail_score -= 2.0
            detail_notes.append("另有 %d 个低置信度疑似手框，按误检忽略" % weak_count)
        if nf < (desired or 0) and nf > 0:
            detail_notes.append("人脸可能少于期望（YOLO 对二次元/侧脸会漏检），不淘汰")
        detail_score = _clamp(detail_score)
        detail_available = True
    else:
        detail_score = 60.0
        detail_available = False
        detail_notes.append("检测不可用：细节分取中性值，不淘汰")

    # ---- 人物数量维度 ----
    if available:
        if desired is None:
            people_score = 75.0
            people_notes = ["提示词/参数未明确人数，不设硬上限"]
        elif nf == desired:
            people_score = 100.0
            people_notes = []
        elif nf > desired:
            people_score = 10.0
            people_notes = ["检测到 %d 张脸，多于意图 %d 人" % (nf, desired)]
        elif nf == 0:
            people_score = 45.0
            people_notes = ["意图 %d 人，但未检测到脸（可能漏检），不淘汰" % desired]
        else:
            people_score = 55.0
            people_notes = ["检测到 %d 张脸，少于意图 %d 人" % (nf, desired)]
        people_available = True
    else:
        people_score = 60.0
        people_notes = ["检测不可用，人数维度取中性值"]
        people_available = False

    # ---- 画质维度：技术分 + 本地指标 ----
    quality_notes = []
    local_score = metrics["scores"]["local"] if metrics else None
    if tech_score is not None and local_score is not None:
        quality_score = 0.6 * tech_score + 0.4 * local_score
        quality_available = True
        quality_basis = "tech+local"
    elif tech_score is not None:
        quality_score = tech_score
        quality_available = True
        quality_basis = "tech"
        quality_notes.append("本地读图失败，画质仅依据技术分")
    elif local_score is not None:
        quality_score = local_score
        quality_available = True
        quality_basis = "local"
        quality_notes.append("未提供有效技术分，画质仅依据本地指标")
    else:
        quality_score = 60.0
        quality_available = False
        quality_basis = "none"
        quality_notes.append("技术分与本地读图均不可用，画质取中性值")
    if tech_score is not None and tech_score < 85.0:
        warnings.append("技术分 %.1f < 85，仅降排序不直接淘汰" % tech_score)
    if metrics:
        if metrics["scores"]["sharpness"] < 35.0:
            warnings.append("清晰度偏低（拉普拉斯方差 %.1f）" % metrics["sharpness"])
        if metrics["brightness"] < 0.15 or metrics["brightness"] > 0.90:
            warnings.append("曝光异常（亮度 %.2f）" % metrics["brightness"])

    dims = {
        "detail": {
            "score": round(_clamp(detail_score), 2),
            "weight": WEIGHTS["detail"],
            "available": bool(detail_available),
            "faces": nf if available else None,
            "hands": nh if available else None,
            "hand_limit": (desired * 2 if (isinstance(desired, int) and desired > 1)
                           else _HAND_LIMIT_UNKNOWN) if available else None,
            "face_clipped": bool(clipped) if available else None,
            "notes": detail_notes,
        },
        "composition": {
            "score": round(_clamp(comp_score), 2),
            "weight": WEIGHTS["composition"],
            "available": bool(comp_available),
            "face_area_ratio": round(face_ratio, 5) if face_ratio is not None else None,
            "face_clipped": bool(clipped) if available else None,
            "notes": (["最大脸占比 %.2f%%，贴边/裁切=%s" % ((face_ratio or 0.0) * 100.0, "是" if clipped else "否")]
                      if (available and faces) else
                      (["未检测到脸，构图取中性偏保守分"] if available else ["检测不可用，构图取中性值"])),
        },
        "quality": {
            "score": round(_clamp(quality_score), 2),
            "weight": WEIGHTS["quality"],
            "available": bool(quality_available),
            "basis": quality_basis,
            "tech_score": round(tech_score, 2) if tech_score is not None else None,
            "local_score": round(local_score, 2) if local_score is not None else None,
            "metrics": metrics,
            "notes": quality_notes,
        },
        "people": {
            "score": round(_clamp(people_score), 2),
            "weight": WEIGHTS["people"],
            "available": bool(people_available),
            "expected": desired,
            "detected": nf if available else None,
            "source": source,
            "prompt_count": prompt_count,
            "notes": people_notes,
        },
    }
    total = sum(dims[k]["score"] * WEIGHTS[k] for k in WEIGHTS)
    total = round(_clamp(total), 2)

    return {
        "path": path,
        "total": total,
        "reject": bool(reasons),
        "reasons": reasons,
        "warnings": warnings,
        "dimensions": dims,
        "score": round(tech_score, 2) if tech_score is not None else None,
        "detector_available": bool(available),
        "identity": {
            "src": None if identity_src is None else str(identity_src),
            "score": None,
            "applied": False,
            "note": "identity_src 已预留，由主会话后续加分",
        },
        "pose": {
            "src": None if pose_src is None else str(pose_src),
            "score": None,
            "applied": False,
            "note": "pose_src 已预留，由主会话后续加分",
        },
    }


def rank(rows):
    """按 total 从高到低返回原始索引列表，排除 reject 和无效行；同分保持原顺序。"""
    if not isinstance(rows, (list, tuple)):
        return []
    keyed = []
    for idx, row in enumerate(rows):
        if not isinstance(row, dict) or row.get("reject"):
            continue
        total = _to_float(row.get("total"))
        if total is None:
            continue
        keyed.append((-total, idx))
    keyed.sort(key=lambda item: (item[0], item[1]))
    return [idx for _, idx in keyed]

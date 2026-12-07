# -*- coding: utf-8 -*-
"""出图总检：技术关 + 参数关 + 结构预筛（+ 可选结构拼版），一条命令给结论。

用法:
  python tools/qa.py refs/out/xxx.png
  python tools/qa.py refs/out/xxx.png --sheet          # 额外出结构拼版（九宫格+FACE+CROTCH+HAND，人眼看）
  python tools/qa.py refs/out/xxx.png --no-prescreen   # 跳过 YOLO（没装 torch 的机器）
  python tools/qa.py refs/out/a.png refs/out/b.png --json

判定：
  技术分 >= 85（与 AGENTS/桥接一致）
  + 参数关不过（hq2 的 hires 缩水）直接判 FAIL
  + 结构预筛的脸/手数量对上（单人要 1 脸 2 手；双人用 --faces 2）
  三项全过才是 PASS；分数只说明画质，结构/身份仍靠人眼。
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PY = sys.executable
PICK = os.path.join(ROOT, "refs", "pick")
# 【2026-12-05】质量记账：按文件内容 sha256 存一条，桥接发图时用同一个哈希去查。
# 用内容而不是路径，是因为「先过关、再把文件换掉」这条路必须堵死：
# 同一个路径换一张废图，哈希变了，旧记录自然不再作数。
QA_LEDGER = os.path.join(ROOT, "state", "image-qa")

COMFY_PY_CANDIDATES = [
    r"F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe",
    r"F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/.venv/Scripts/python.exe",
    r"F:/Comfy-Desktop/ComfyUI-Shared/.venv/Scripts/python.exe",
]


def comfy_python():
    env = os.environ.get("COMFY_PY")
    if env:
        # 显式指定时只认它：指到不存在的路径就是「检测不可用」，不偷偷回落到候选表。
        return env if os.path.exists(env) else None
    for p in COMFY_PY_CANDIDATES:
        if os.path.exists(p):
            return p
    return None


def run(cmd, timeout=600):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           encoding="utf-8", errors="replace")
        return r.returncode, (r.stdout or ""), (r.stderr or "")
    except Exception as e:
        return -1, "", str(e)


def last_json(text):
    for line in reversed((text or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{") or line.startswith("["):
            try:
                return json.loads(line)
            except Exception:
                continue
    return None


def fish(path, style=None, ignore_size=False, profile=None):
    cmd = [PY, os.path.join(ROOT, "tools", "fish_check.py"), path, "--json"]
    if style:
        cmd += ["--style", style]
    if ignore_size:
        cmd += ["--ignore-size"]
    if profile and profile != "auto":
        cmd += ["--profile", profile]
    rc, out, err = run(cmd, timeout=300)
    data = last_json(out)
    if isinstance(data, list) and data:
        return data[0]
    return {"error": (err or out or "fish_check 没输出")[:200]}


def prescreen(path, conf=0.35):
    py = comfy_python()
    if not py:
        return {"skipped": "找不到 ComfyUI 的 python（需要 torch+ultralytics）"}
    os.makedirs(PICK, exist_ok=True)
    out_jpg = os.path.join(PICK, "prescreen_%s.jpg" % os.path.splitext(os.path.basename(path))[0])
    cmd = [py, os.path.join(ROOT, "tools", "detail_prescreen.py"), path,
           "--json", "--out", out_jpg, "--conf", str(conf)]
    rc, out, err = run(cmd, timeout=300)
    data = last_json(out)
    if isinstance(data, dict):
        data["annotated"] = out_jpg
        return data
    return {"skipped": "预筛没跑起来：%s" % ((err or out or "")[:160])}


def sheet(path, hands=None):
    os.makedirs(PICK, exist_ok=True)
    out_jpg = os.path.join(PICK, "audit_%s.jpg" % os.path.splitext(os.path.basename(path))[0])
    cmd = [PY, os.path.join(ROOT, "tools", "audit_sheet.py"), path, "--out=" + out_jpg]
    # 2026-12-05：把预筛的高置信度手框传进去，拼版才会给出真正能数指头的 HAND 块。
    # 以前只给九宫格+FACE+CROTCH，六根手指根本没人看得见。
    boxes = []
    for h in (hands or []):
        b = h.get("box") if isinstance(h, dict) else h
        if b and len(b) == 4:
            boxes.append(",".join(str(int(v)) for v in b))
    if boxes:
        cmd.append("--hands=" + ";".join(boxes[:4]))
    rc, out, err = run(cmd, timeout=300)
    if os.path.exists(out_jpg):
        return out_jpg
    return None




META_JSON = os.path.join(ROOT, "state", "lora-meta.json")
GENERIC_TRIGGERS = {
    "1girl", "1boy", "solo", "long hair", "short hair", "white background",
    "simple background", "looking at viewer", "2girls", "masterpiece", "best quality",
}
TRIGGERS_JSON = os.path.join(ROOT, "state", "lora-triggers.json")
OVERRIDES_JSON = os.path.join(ROOT, "state", "lora-trigger-overrides.json")


def _json_or(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def effective_trigger(base):
    """取出图时**真正注入**的那个触发词，顺序与 comfy_flow.lora_tuning 一致。

    2026-12-06 修：以前直接读 lora-meta.json 的 triggers，那是整串训练词
    （1girl, long hair, heterochromia, white hair…），拿它判身份两头都不准：
    真触发词漏了也可能因为命中某个外观词而放行，反过来又会因为没写 heterochromia 误报。
    """
    ov = _json_or(OVERRIDES_JSON, {})
    if isinstance(ov, dict):
        hit = ov.get(base)
        if isinstance(hit, str) and hit.strip():
            return hit.strip()
    exported = _json_or(TRIGGERS_JSON, {})
    if isinstance(exported, dict):
        low = {str(k).casefold(): v for k, v in exported.items()}
        if base.casefold() in low:
            val = low[base.casefold()]
            return val.strip() if isinstance(val, str) else ""
    meta = _json_or(META_JSON, {})
    trig = ((meta.get(base) or {}).get("triggers") or "").strip()
    if not trig:
        return ""
    tokens = [x.strip() for x in trig.split(",") if x.strip()]
    specific = [x for x in tokens if x.casefold() not in GENERIC_TRIGGERS]
    return specific[0] if specific else ""


def _node_text(graph, nid, depth=0):
    if depth > 4:
        return ""
    node = graph.get(str(nid)) or graph.get(nid)
    if not isinstance(node, dict):
        return ""
    inp = node.get("inputs") or {}
    t = inp.get("text")
    if isinstance(t, str):
        return t
    if isinstance(t, list) and t:
        return _node_text(graph, t[0], depth + 1)
    for k in ("prompt", "value", "string"):
        v = inp.get(k)
        if isinstance(v, str):
            return v
    return ""


# 2026-12-05 修：以前用子串匹配，误判极多——「documentary」里有 cum、「sexy」里有 sex、
# 「裸色高跟鞋」里有 裸，结果正经图全被强制 NEED_EYES 永远发不出去。改成：
# 英文按词边界匹配，中文只认明确露骨的词元（裸体/全裸/阴部…），不再用光秃秃的「裸」。
EXPLICIT_RE = re.compile(
    r"(?:^|[,\s])(?:nude|naked|topless|pussy|vagina|labia|clitoris|vulva|nipple|areola|"
    r"spread legs|penetration|explicit|nsfw)(?:$|[,\s])"
    r"|裸体|全裸|赤裸|裸身|露骨|阴部|阴唇|私处|下体|乳晕|张开双腿|m字腿",
    re.I)


def is_explicit(path):
    """露骨图判定：只看正向提示词（负面词里常写着 nude，不能算）。"""
    text = png_positive_text(path)
    if not text:
        return False
    return bool(EXPLICIT_RE.search(text))


def png_positive_text(path):
    """挖出真正的正向提示词。顺着采样器的 positive 连线找，负面词不会被带进来。
    千问用的是 TextEncodeQwenImage21，不是 CLIPTextEncode，靠类名白名单会漏。"""
    try:
        from PIL import Image as _I
        with _I.open(path) as im:
            raw = (getattr(im, "text", None) or {}).get("prompt") or ""
        if not raw:
            return ""
        graph = json.loads(raw)
        if not isinstance(graph, dict):
            return ""
        for node in graph.values():
            if not isinstance(node, dict):
                continue
            inp = node.get("inputs") or {}
            pos = inp.get("positive")
            if isinstance(pos, list) and pos:
                txt = _node_text(graph, pos[0])
                if txt.strip():
                    return txt.lower()
        parts = []
        for node in graph.values():
            if isinstance(node, dict) and "TextEncode" in str(node.get("class_type") or ""):
                t = (node.get("inputs") or {}).get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t)
        return "\n".join(parts).lower()
    except Exception:
        return ""


def identity_warns(path, params):
    """角色 LoRA 挂上了、触发词却没写进正向 prompt —— 身份最容易翻车的地方。"""
    warns = []
    loras = (params or {}).get("dsh_loras") or ""
    if not loras:
        return warns
    positive = png_positive_text(path)
    if not positive:
        return warns
    low_pos = positive.casefold()
    for item in loras.split(","):
        name = item.rsplit(":", 1)[0]
        base = os.path.basename(name)
        trig = effective_trigger(base)
        if not trig:
            continue
        if trig.casefold() not in low_pos:
            warns.append("身份：LoRA %s 的实际触发词（%s）不在正向 prompt 里，角色特征可能出不来"
                         % (base, trig))
    return warns


def file_sha256(path):
    """按文件内容算哈希：质量记录绑内容不绑路径（同路径换图就失效）。"""
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return ""
    return h.hexdigest()


def record_path(sha):
    return os.path.join(QA_LEDGER, str(sha) + ".json")


def read_record(sha):
    if not sha:
        return None
    try:
        with open(record_path(sha), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def write_record(rec, sha):
    """写质量记录。复核相关的事实（看拼版 / 人工确认）是独立状态：重跑自检不能洗掉它们。"""
    if not sha:
        return False
    try:
        os.makedirs(QA_LEDGER, exist_ok=True)
        prev = read_record(sha) or {}
        entry = {
            "sha256": sha,
            "path": rec.get("path"),
            "verdict": rec.get("verdict"),
            "score": rec.get("score"),
            "reasons": rec.get("reasons") or [],
            "warns": rec.get("warns") or [],
            "faces": rec.get("faces"),
            "hands": rec.get("hands"),
            "detector": rec.get("detector"),
            "explicit": bool(rec.get("explicit")),
            "sheet": rec.get("sheet"),
            "checkedAt": int(time.time()),
        }
        # 复核是两步：先真的看过这张图的拼版（sheetAt），再显式确认（auditedAt）。
        # 两个时间戳都按 sha256 绑在这一张图上：内容一换就是另一条记录，旧确认自然失效。
        for key in ("sheetAt", "auditedAt", "auditNote"):
            if prev.get(key):
                entry[key] = prev[key]
        tmp = record_path(sha) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(entry, f, ensure_ascii=False)
        os.replace(tmp, record_path(sha))
        return True
    except Exception as e:
        print("[质量记录写入失败] %s" % e, file=sys.stderr)
        return False


def mark_sheet_seen(sha):
    """记「这张图的拼版已经真的送到模型眼前了」。没有记录就不写：先有判定再谈复核。"""
    if not sha:
        return "no_file"
    try:
        entry = read_record(sha)
        if not entry:
            return "no_record"
        os.makedirs(QA_LEDGER, exist_ok=True)
        entry["sheetAt"] = int(time.time())
        tmp = record_path(sha) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(entry, f, ensure_ascii=False)
        os.replace(tmp, record_path(sha))
        return "ok"
    except Exception as e:
        print("[拼版送达记账失败] %s" % e, file=sys.stderr)
        return "write_failed"


def ack_audit(sha, note=""):
    """记「已经过完九宫格并放行」。必须是两步走：拼版先真的看过，才允许确认。

    返回状态串（ok / no_file / no_record / bad_verdict / no_sheet），
    调用方按它给具体原因——只回一句「成功」没法区分是没记录还是没看图。
    """
    if not sha:
        return "no_file"
    try:
        entry = read_record(sha)
        if not entry:
            return "no_record"
        # FAIL / UNKNOWN 不许靠「确认」翻案：确认只解决「技术过关但必须人眼」这一类。
        if str(entry.get("verdict") or "").upper() not in ("NEED_EYES", "WARN", "PASS"):
            return "bad_verdict"
        # 先看后确认：没有 sheetAt 说明这张图的拼版从没送达过，不能直接确认。
        if not entry.get("sheetAt"):
            return "no_sheet"
        os.makedirs(QA_LEDGER, exist_ok=True)
        entry["auditedAt"] = int(time.time())
        entry["auditNote"] = str(note or "")[:200]
        tmp = record_path(sha) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(entry, f, ensure_ascii=False)
        os.replace(tmp, record_path(sha))
        return "ok"
    except Exception as e:
        print("[复核记账失败] %s" % e, file=sys.stderr)
        return "write_failed"


# 明确要「只拍局部」的构图：裁切/特写/半身。这类图里画面出现半张脸、背景飘进一张脸
# 都是正常的，不能拿「脸数多于期望」去硬判多脸。
CROP_INTENT = ("特写", "近景", "半身", "局部", "裁切", "裁剪", "close-up", "closeup",
               "cropped", "half body", "half-body", "portrait crop", "face focus")


def crop_intent(text):
    t = (text or "").casefold()
    return any(word in t for word in CROP_INTENT)


def expected_faces(path):
    """从正向提示词推断这片画面该有几个人；推不出来返回 None（= 不设硬上限）。

    2026-12-05 修：千问线主推中文，只认英文标签会把「两个成年人并肩合照」判成单人，
    然后两张脸反而被当成多脸硬拦。中文数量和常用说法都要认。
    返回 None 表示「提示词没说人数」：这种情况**不能**默认按 1 个硬卡，
    多脸只降级成 NEED_EYES 让人确认，不直接判死（语音/合照/群像都可能）。
    """
    text = png_positive_text(path)
    if not text:
        return None
    total = 0
    for m in re.finditer(r"\b(\d+)\s*(girl|girls|boy|boys|woman|women|man|men|person|people)\b", text):
        try:
            total += int(m.group(1))
        except ValueError:
            pass
    if total:
        return max(1, min(6, total))
    # 多到数不清的群像：不设上限，交给 NEED_EYES
    if re.search(r"多人|群像|一群人|众人|人群|group of", text):
        return None
    for words, count in (
        (("双人", "两人", "俩人", "两个人", "二位", "两位", "一对", "情侣", "合照", "并肩", "同框"), 2),
        (("三人", "三个人", "三位"), 3),
        (("单人", "一人", "一个人", "独自"), 1),
    ):
        if any(word in text for word in words):
            return count
    # 「2 个人 / 3 位女性 / 两个女孩」这类混合写法
    m = re.search(r"([1-6])\s*(?:个|位|名)?\s*(?:人|女孩|男孩|女性|男性|少女|少年)", text)
    if m:
        return int(m.group(1))
    if re.search(r"\b(couple|two shot|two people|both of them)\b", text):
        return 2
    return None


def judge(f, p, want_faces, want_hands, crop=False):
    reasons = []
    score = f.get("score")
    if f.get("error"):
        reasons.append("技术关失败：%s" % f["error"])
    elif score is None:
        reasons.append("技术关没拿到分")
    elif score < 85:
        reasons.append("技术分 %.1f < 85" % score)

    for item in f.get("diagnostics") or []:
        if item.get("severity") == "high":
            reasons.append("硬缺陷：%s" % item.get("message"))

    warns = []
    eyes = []   # 需要人眼确认（技术过关但不给自动放行）
    if p and not p.get("skipped"):
        # 构图关（2026-12-01）：脸必须完整在画面内、占比不能过小——专抓「头被裁掉/构图崩」
        try:
            sw, sh = (p.get("size") or [0, 0])[:2]
            faces = p.get("faces") or []
            if faces and sw and sh:
                big = max(faces, key=lambda f: (f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]))
                x1, y1, x2, y2 = big["box"][:4]
                area = (x2 - x1) * (y2 - y1) / float(sw * sh)
                margin = 0.015
                clipped = (x1 <= sw * margin or y1 <= sh * margin
                           or x2 >= sw * (1 - margin) or y2 >= sh * (1 - margin))
                if clipped:
                    reasons.append("构图：脸贴边/被裁切（框 %d,%d-%d,%d），重画或换机位"
                                   % (x1, y1, x2, y2))
                if area < 0.012:
                    warns.append("构图：脸只占画面 %.1f%%，主体过小或太远" % (area * 100))
        except Exception as _e:
            warns.append("构图关跳过：%s" % _e)
        nf = len(p.get("faces") or [])
        # 2026-12-05 放宽：手模型会在手臂/膝盖/交叠处出 0.3-0.5 的假框，全量计数会冤枉正常图。
        # 只按「置信度 ≥0.5」的框判多手；低置信度的单独提示，绝不据此判 FAIL。
        raw_hands = p.get("hands") or []
        hands_hi = [h for h in raw_hands if float(h.get("conf") or 0) >= 0.5]
        hands_low = [h for h in raw_hands if float(h.get("conf") or 0) < 0.5]
        nh = len(hands_hi)
        # 多出来 = 真问题；少/零 = YOLO 对二次元、侧脸、刻意裁切本来就会漏检，只警告。
        # 人数未知（want_faces=None）时不拿 1 当硬上限：多脸只降级 NEED_EYES 让人确认。
        # 明确裁切/特写构图（crop=True）同样不硬判多脸——半张脸、背景飘一张脸都正常。
        if want_faces is None:
            if nf >= 2:
                if crop:
                    warns.append("检测到 %d 张脸：构图要求裁切/特写，确认主脸没被切、多余那张不是穿帮" % nf)
                else:
                    eyes.append("检测到 %d 张脸，但提示词没说几个人：先确认是双人/合照还是多脸"
                                "——单人图出现两张脸就是重画（明确人数可传 --faces N）" % nf)
            elif nf == 0:
                warns.append("没有从提示词确认人数，YOLO 也没抓到脸：人眼确认构图")
        elif want_faces and nf > want_faces:
            if crop:
                # 裁切/特写构图里多一张脸可能只是背景路人，不判死；但也不能默认放行
                # （一张身体配两颗头也是这种形状，机器分不出），交给拼版审一眼。
                eyes.append("脸数 %d 多于期望 %d：构图要求裁切/特写，确认主脸没被切、"
                            "多余那张不是穿帮（不判失败，但要过一眼）" % (nf, want_faces))
            else:
                reasons.append("脸数 %d 多于期望 %d：疑似多脸" % (nf, want_faces))
        elif want_faces and nf == 0:
            warns.append("YOLO 没抓到脸：可能糊脸/侧面/被裁，也可能二次元脸认不出——人眼确认")
        elif want_faces and nf < want_faces:
            warns.append("脸数 %d 少于期望 %d：可能被裁切、遮挡，或 YOLO 漏检——人眼确认是不是真的少了人"
                         % (nf, want_faces))

        # 2026-12-03 主人定：手不要求一定有两只，构图遮挡/出画都正常。
        # 只查「多出来的手」，以及抓到的手要人眼看指头细节。
        hand_limit = want_hands if want_hands else 2
        if nh > hand_limit:
            reasons.append("抓到 %d 只高置信度手（上限 %d）：疑似多手，真缺陷" % (nh, hand_limit))
        elif want_hands and nh < want_hands:
            warns.append("手数 %d（要求 %d）：手可能被遮挡或出画（不算缺陷，仅提示）" % (nh, want_hands))
        if hands_low:
            warns.append("另有 %d 个低置信度疑似手框（%s）按误检忽略，不算多手"
                         % (len(hands_low), "、".join("%.2f" % float(h.get("conf") or 0)
                                                      for h in hands_low)))
        if 0 < nh <= hand_limit:
            warns.append("抓到 %d 只高置信度手：**指头几根机器数不了**（本机无手部关键点模型），"
                         "必须看拼版 HAND 块逐指数——多一根/粘连都算废图" % nh)

        # 预筛的 flags 是「提示」不是判决：多手多脸上面已按数量硬判，这里只提醒
        for flag in p.get("flags") or []:
            warns.append("预筛：" + flag)

    if reasons:
        return "FAIL", reasons, warns
    if eyes:
        return "NEED_EYES", reasons, warns + eyes
    return ("WARN" if warns else "PASS"), reasons, warns


def main():
    ap = argparse.ArgumentParser(description="出图总检：技术关 + 参数关 + 结构预筛")
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--style", help="覆盖自检风格 standard/monochrome/soft/low_key")
    ap.add_argument("--faces", type=int, default=None,
                    help="期望脸数：不填按正向提示词自动推断（2girls/1girl and 1boy 等）；双人图也可显式写 2；0=不检查")
    ap.add_argument("--hands", type=int, default=0,
                    help="要求的手数；默认 0＝不要求数量（手被遮挡/出画不算缺陷，只查多余手），双人图可显式写数")
    ap.add_argument("--no-prescreen", action="store_true", help="跳过 YOLO 预筛")
    ap.add_argument("--sheet", action="store_true", help="额外出结构拼版（九宫格 + FACE + CROTCH + HAND = 13 块；预筛检出手框时按 12+N 扩到 13~16 块）")
    ap.add_argument("--explicit", action="store_true",
                    help="强制按露骨图处理：永不自动 PASS，只给 NEED_EYES（默认从正向提示词自动判断）")
    ap.add_argument("--conf", type=float, default=0.35)
    ap.add_argument("--ignore-size", action="store_true", help="只比画质：尺寸不计分、不判硬缺陷")
    ap.add_argument("--profile", choices=("auto", "real", "anime"), default="auto",
                    help="评分标准：auto 按 PNG 底座自动认（qwen=写实，illustrious=二次元）")
    ap.add_argument("--record", action="store_true",
                    help="把这次判定写进 state/image-qa/<sha256>.json，供桥接发图时按内容查（MCP 默认开）")
    ap.add_argument("--ack-audit", action="store_true",
                    help="记「这张图已经过完九宫格」：必须在 --sheet-seen 之后（先看后确认），"
                         "否则返回 no_sheet。FAIL/未知判定不会被确认翻案")
    ap.add_argument("--sheet-seen", action="store_true",
                    help="记「这张图的结构拼版（13 块）已经真的送到眼前」（comfy_audit 出图后调用）。"
                         "这是复核的第一步，单独它不算确认")
    ap.add_argument("--audit-note", default="", help="复核备注（谁看、看了什么），最多 200 字")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    # 复核两步：先记「看过拼版」，再记「确认放行」。都按内容 sha256 绑在这一张图上。
    if args.ack_audit or args.sheet_seen:
        out = []
        for path in args.paths:
            sha = file_sha256(path)
            if args.sheet_seen:
                state = mark_sheet_seen(sha) if sha else "no_file"
                key, done = "marked", state == "ok"
            else:
                state = ack_audit(sha, args.audit_note) if sha else "no_file"
                key, done = "acked", state == "ok"
            rec = read_record(sha) if sha else None
            out.append({"file": os.path.basename(path), "path": path, "sha256": sha,
                        key: done, "reason": state,
                        "audited": bool((rec or {}).get("auditedAt")),
                        "sheetAt": (rec or {}).get("sheetAt"),
                        "verdict": (rec or {}).get("verdict")})
            if not args.json:
                print("%s %s sha=%s %s" % ("SEEN" if args.sheet_seen else "ACK", path,
                                           (sha or "-")[:12], state))
        if args.json:
            print(json.dumps(out, ensure_ascii=False, indent=1))
        return 0 if out and all(r.get("marked", r.get("acked")) for r in out) else 1

    results = []
    for path in args.paths:
        if not os.path.exists(path):
            results.append({"file": path, "verdict": "FAIL", "reasons": ["文件不存在"]})
            continue
        f = fish(path, args.style, args.ignore_size, args.profile)
        p = None if args.no_prescreen else prescreen(path, args.conf)
        # 脸数期望：显式 --faces 优先；没给就按正向提示词推断（中英文都认）。
        # 推断不出来是 None＝不设硬上限（未知人数不能默认按 1 卡）。
        prompt_text = png_positive_text(path)
        want_faces = args.faces if args.faces is not None else expected_faces(path)
        crop = crop_intent(prompt_text)
        verdict, reasons, warns = judge(f, p, want_faces, args.hands, crop)
        # 2026-12-03：技术分只说明「画质干净」，管不了解剖和构图。
        # 露骨图一律不给自动 PASS——必须人眼过九宫格，机器只负责把可疑的拦下来。
        explicit = args.explicit or is_explicit(path)
        if verdict != "FAIL" and explicit:
            verdict = "NEED_EYES"
            warns.append("露骨图：技术分 %s 只代表画质干净，裆部/四肢/连接处必须人眼过九宫格" % f.get("score"))
        warns += identity_warns(path, f.get("params"))
        if args.no_prescreen:
            detector = "disabled"
        elif p is None or p.get("skipped"):
            detector = "unavailable"      # 没有 torch/ultralytics 或预筛跑挂：结构未知
        else:
            detector = "ok"
        # 结构关没跑成 ≠ 没问题。检测器不可用（自动模式下）一律不给自动 PASS：
        # 降成 NEED_EYES，让它走人眼/模型过拼版再确认，别拿「技术分高」冒充「结构看过了」。
        # 显式 --no-prescreen 是人工决定，保留人的判断（记录里仍标 disabled）。
        if detector == "unavailable" and verdict in ("PASS", "WARN"):
            verdict = "NEED_EYES"
            warns.append("结构检测不可用（找不到 ComfyUI 的 python / torch+ultralytics，或预筛跑挂）："
                         "这一关没检查过，不算自动通过——过拼版确认后再发")
        sha = file_sha256(path)
        prev = read_record(sha) or {}
        rec = {
            "file": os.path.basename(path),
            "path": path,
            "sha256": sha,
            "size": f.get("size"),
            "score": f.get("score"),
            "verdict": verdict,
            "reasons": reasons,
            "warns": warns,
            "issues": f.get("issues") or [],
            "params": f.get("params"),
            "faces": None if not p else len(p.get("faces") or []) if not p.get("skipped") else None,
            "hands": None if not p else len(p.get("hands") or []) if not p.get("skipped") else None,
            "want_faces": want_faces,
            "expect_faces": ("explicit" if args.faces is not None
                             else ("prompt" if want_faces else "unknown")),
            "crop": crop,
            "detector": detector,
            "prescreen_note": (p or {}).get("skipped"),
        }
        rec["explicit"] = explicit
        if args.sheet or explicit:
            rec["sheet"] = sheet(path, (p or {}).get("hands"))
        # 复核确认是「绑定这张图」的独立事实：重跑判定不会凭空产生它，也不会把它洗掉。
        rec["audited"] = bool(prev.get("auditedAt"))
        if rec["audited"]:
            rec["auditedAt"] = prev.get("auditedAt")
        # 能不能普通发送：PASS/WARN 可以；NEED_EYES 只有已复核才行；FAIL 永远不行。
        rec["sendable"] = verdict in ("PASS", "WARN") or (verdict == "NEED_EYES" and rec["audited"])
        if args.record:
            write_record(rec, sha)
        results.append(rec)

    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=1))
    else:
        for r in results:
            mark = r["verdict"]
            print("[%s] %s  %s 分  %s" % (mark, r["file"], r.get("score", "?"),
                                          "%dx%d" % tuple(r["size"]) if r.get("size") else "?"))
            if r.get("faces") is not None or r.get("hands") is not None:
                print("       结构：脸 %s / 手 %s" % (r.get("faces"), r.get("hands")))
            elif r.get("prescreen_note"):
                print("       结构：跳过（%s）" % r["prescreen_note"])
            if r.get("params"):
                p = r["params"]
                print("       参数：engine=%s steps=%s hires=%s" % (
                    p.get("dsh_engine"), p.get("dsh_steps"), p.get("dsh_hires")))
            for reason in r["reasons"]:
                print("       ✗ " + reason)
            for w in r.get("warns") or []:
                print("       ? " + w)
            for issue in r["issues"][:4]:
                print("       · " + issue)
            if r.get("sheet"):
                print("       拼版：%s（人眼过：九宫格+FACE+CROTCH+HAND 手部放大）" % r["sheet"])
            print("       发送：%s（detector=%s, 期望脸数=%s, 复核=%s）" % (
                "可以普通发送" if r.get("sendable") else "不许普通发送",
                r.get("detector"), r.get("want_faces"), "已确认" if r.get("audited") else "未确认"))
    # 0=PASS（可发） 1=FAIL（不许发） 2=NEED_EYES（技术过关，但必须人眼确认）
    if any(r["verdict"] == "FAIL" for r in results):
        return 1
    if any(r["verdict"] == "NEED_EYES" for r in results):
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())

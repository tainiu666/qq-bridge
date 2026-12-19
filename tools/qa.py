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
from concurrent.futures import ThreadPoolExecutor
from draw_metadata import png_positive_text
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import unicodedata

from detail_prescreen import hand_policy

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


def prescreen(path, conf=0.35, want_faces=None, want_hands=0):
    """跑预筛。把总检已经确定的人数/手数约定传过去，预筛提示才不会与总检结论打架。"""
    py = comfy_python()
    if not py:
        return {"skipped": "找不到 ComfyUI 的 python（需要 torch+ultralytics）"}
    os.makedirs(PICK, exist_ok=True)
    out_jpg = os.path.join(PICK, "prescreen_%s.jpg" % os.path.splitext(os.path.basename(path))[0])
    cmd = [py, os.path.join(ROOT, "tools", "detail_prescreen.py"), path,
           "--json", "--out", out_jpg, "--conf", str(conf)]
    if isinstance(want_faces, int) and not isinstance(want_faces, bool):
        cmd += ["--faces", str(want_faces)]
    try:
        if int(want_hands or 0) > 0:
            cmd += ["--hands", str(int(want_hands))]
    except (TypeError, ValueError):
        pass
    rc, out, err = run(cmd, timeout=300)
    data = last_json(out)
    if isinstance(data, dict):
        data["annotated"] = out_jpg
        return data
    return {"skipped": "预筛没跑起来：%s" % ((err or out or "")[:160])}


def hand_box_conflict(prompt, size, boxes):
    """Flag implausible targets without deleting detections or relaxing the hand limit."""
    text = str(prompt or "").replace("_", " ")
    if not re.search(r"\b(?:full[ -](?:body|length)|head[ -]to[ -]toe|feet in frame)\b|全身|从头到脚", text, re.I):
        return False
    if not re.search(r"\b(?:hands? (?:behind|above|on) (?:the |her |his )?head|hands (?:resting )?on (?:her |his |the )?(?:knees|hips)|arms? (?:up|raised))\b|双手(?:抱头|举起|放在脑后|放在膝上|叉腰)", text, re.I):
        return False
    height = size[1] if size and len(size) >= 2 else 0
    return bool(height and any(box and len(box) == 4 and (box[1]+box[3]) / 2 >= height*.8
                               for box in boxes or []))


def sheet(path, hands=None, faces=None, handoff=False):
    os.makedirs(PICK, exist_ok=True)
    out_jpg = os.path.join(PICK, "audit_%s.jpg" % os.path.splitext(os.path.basename(path))[0])
    cmd = [PY, os.path.join(ROOT, "tools", "audit_sheet.py"), path, "--out=" + out_jpg]
    if handoff:
        cmd.append("--center")
    # 2026-12-05：把预筛的高置信度手框传进去，拼版才会给出真正能数指头的 HAND 块。
    # 以前只给九宫格+FACE+CROTCH，六根手指根本没人看得见。
    for option, detections in (("--hands=", hands), ("--face-boxes=", faces)):
        boxes = []
        for det in (detections or []):
            b = det.get("box") if isinstance(det, dict) else det
            if b and len(b) == 4:
                boxes.append(",".join(str(int(v)) for v in b))
        if boxes:
            cmd.append(option + ";".join(boxes[:4]))
    rc, out, err = run(cmd, timeout=300)
    if rc == 0 and os.path.exists(out_jpg):
        return out_jpg
    return None




META_JSON = os.path.join(ROOT, "state", "lora-meta.json")


def _json_or(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def effective_trigger(base):
    """Use the same tuning and fallback as generation, without probing model files during QA."""
    from comfy_flow import lora_tuning
    meta = _json_or(META_JSON, {})
    row = next((v for k, v in meta.items() if k.casefold() == base.casefold()), {})
    return lora_tuning(base, metadata=row).get("trigger") or ""


# 2026-12-05 修：以前用子串匹配，误判极多——「documentary」里有 cum、「sexy」里有 sex、
# 「裸色高跟鞋」里有 裸，结果正经图全被强制 NEED_EYES 永远发不出去。改成：
# 英文按词边界匹配，中文只认明确露骨的词元（裸体/全裸/阴部…），不再用光秃秃的「裸」。
EXPLICIT_RE = re.compile(
    r"(?<![a-z0-9])(?:nude|naked|topless|pussy|vagina|labia|clitoris|vulva|nipples?|areolas?|"
    r"spread[-_ ]legs|bare[-_ ]breasts?|penetration|explicit|nsfw|r[-_\s]?18g?)(?![a-z0-9])"
    r"|成人(?:向|插画)|涩图|(?:^|[张幅来画要点个，。,\s])色图(?!片|标|案|表|层|像)"
    r"|裸体|全裸|赤裸|裸身|露骨|阴部|阴唇|私处|下体|乳晕|张开双腿|m字腿",
    re.I)


def has_review_marker(text):
    return bool(EXPLICIT_RE.search(unicodedata.normalize("NFKC", text or "")))


def is_explicit(path):
    """只查正向文字，忽略负面词中用于排除该内容的标签。"""
    return has_review_marker(png_positive_text(path))


_BACKDROP_COLORS = {
    "红": (0, "red|crimson"), "橙": (30, "orange|amber"), "黄": (55, "yellow|golden"),
    "绿": (125, "green|emerald"), "青": (180, "teal|cyan"), "蓝": (225, "blue|navy"),
    "紫": (275, "violet|purple|lavender"), "粉": (320, "pink|rose"),
}
_HUE_BY_NAME = {name: label for label, (_, names) in _BACKDROP_COLORS.items()
                for name in names.split("|")}
_BACKDROP = re.compile(
    r"\b(" + "|".join(_HUE_BY_NAME) + r") (?:velvet |silk |satin |fabric |plain |solid )?"
    r"(?:background|backdrop|drapes?|curtains?)\b"
    r"|([红橙黄绿青蓝紫粉])色?(?:的)?(?:天鹅绒|丝绒|绸缎|绒布)?(?:背景|布景|窗帘|帷幕|幕布)")


def background_review(prompt, report):
    """Conservative color cue for review only. Never alter score, verdict or seed."""
    text = (prompt or "").lower().replace("_", " ")
    hues = report.get("sideHues")
    if hues is None and report.get("curtainHues") and any(
            re.search(r"窗帘|帷幕|幕布|\b(?:curtains?|drapes?)\b", match[0])
            for match in _BACKDROP.finditer(text)):
        hues = report["curtainHues"]
    if not isinstance(hues, list) or len(hues) != 2 or report.get("style") == "monochrome":
        return None
    if re.search(r"渐变|多色|双色|黑白|灰度|拼贴|(?:换|改|变)成|去掉|移除|不要|"
                 r"\b(?:gradient|multicolou?red|two[- ]tone|monochrome|black and white|"
                 r"remove|replace|without|avoid|instead of)\b|\bno (?!humans?\b|people\b)", text):
        return None
    targets = {cn or _HUE_BY_NAME[en] for en, cn in _BACKDROP.findall(text)}
    if len(targets) != 1:
        return None
    target = targets.pop()
    expected = _BACKDROP_COLORS[target][0]
    def distance(a, b):
        return abs((a - b + 180) % 360 - 180)
    if distance(*hues) > 25 or min(distance(val, expected) for val in hues) < 55:
        return None
    observed = min(_BACKDROP_COLORS, key=lambda label:
                   sum(distance(_BACKDROP_COLORS[label][0], val) for val in hues))
    return ("背景配色待核对。提示词指定%s色，画面左上和右上边带都偏%s。"
            "先排除人物遮挡或彩光，确认颜色有没有跑到衣服或头发上。"
            "若需纠偏，把基础色紧贴对应物体，减弱干扰色光。" % (target, observed))


def portrait_warns(prompt, report):
    """These hints are for visual review, never an automatic rejection."""
    top = report.get("portraitTop") or {}
    if not top or not (report.get("params") or {}).get("dsh_loras"):
        return []
    text = (prompt or "").casefold().replace("_", " ")
    if not re.search(r"\b(?:headroom|hair ornament|hair flower|halo|crown|horns?|fox ears|headpiece|hairclip)\b|头饰|留白|发饰", text):
        return []
    hints = []
    if top.get("touch") and not re.search(r"close[- ]?up|cropped head|特写", text):
        hints.append("上缘有轮廓贴边，放大核对头饰和发顶。若被裁掉，拉远景别并留出头饰空间。")
    if (report.get("style") != "monochrome" and not report.get("sideHues")
            and max(top.get("rgb") or [255]) < 42 and _BACKDROP.search(text)
            and not re.search(r"gradient|multicolor|monochrome|渐变|黑白", text)):
        hints.append("顶部底色很暗，左右未取到稳定色相。核对指定背景颜色是否仍可辨认。")
    return hints


def identity_warns(path, params):
    """角色 LoRA 挂上了、触发词却没写进正向 prompt —— 身份最容易翻车的地方。"""
    warns = []
    loras = (params or {}).get("dsh_loras") or ""
    if not loras:
        return warns
    positive = png_positive_text(path)
    if not positive:
        return warns
    from draw_character import has_identity
    for item in loras.split(","):
        name, sep, weight = item.rpartition(":")
        if not sep:
            name = item
        else:
            try:
                if float(weight) <= 0:
                    continue
            except ValueError:
                name = item
        base = os.path.basename(name)
        trig = effective_trigger(base)
        if not trig:
            continue
        if not has_identity(positive, trig):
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
            "style": rec.get("style"),
            "reasons": rec.get("reasons") or [],
            "warns": rec.get("warns") or [],
            "faces": rec.get("faces"),
            "hands": rec.get("hands"),
            "faceBoxes": rec.get("faceBoxes", []),
            "handBoxes": rec.get("handBoxes", []),
            "handoff": bool(rec.get("handoff")),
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


def _canon_en_person(noun):
    special = {"women": "woman", "men": "man", "people": "person", "persons": "person",
               "children": "child", "ladies": "lady", "gentlemen": "gentleman"}
    if noun in special:
        return special[noun]
    return noun[:-1] if noun.endswith("s") and not noun.endswith("ss") else noun


def _people_total(counts):
    # “two adults, one woman and one man” describes two people twice.
    # Only add disjoint groups, otherwise prefer the explicit total.
    def group(*labels):
        return max((counts.get(key, 0) for key in labels), default=0)

    total = max(max(counts.values(), default=0),
                group("adult", "成年人", "成人", "大人") + group("child", "kid", "儿童", "孩子", "小孩"),
                group("woman", "lady", "女性", "女人", "女子", "女士") +
                group("man", "gentleman", "男性", "男人", "男子", "男士") +
                group("girl", "女孩", "少女", "女生") + group("boy", "男孩", "少年", "男生"))
    return min(6, total) if total else None


def needs_handoff_review(text, count):
    """Only explicit multi-person transfers need a joint check of both contacts."""
    if not count or count < 2:
        return False
    text = (text or "").replace("_", " ").lower()
    return bool(re.search(
        r"交接(?:一|同|礼|包|伞|物)|递给|递出|接过|(?:递|接|交换|送)[^，。,\n]{0,8}(?:伞|礼物|礼盒|盒子|票|花束|书本|杯子|包裹)"
        r"|\b(?:handing|giving|gives?|receiving|receives?|passing|passes|offering|exchanging)\b"
        r"[^,，。\n]{0,50}\b(?:gift|present|box|umbrella|bouquet|flowers?|ticket|parcel|book|cup|letter|package|key|bag)\b"
        r"|\bboth holding (?:the )?same\b", text))


def expected_faces(path):
    """从正向提示词推断画面该有几个人；推不出来返回 None（= 不设硬上限）。

    只认明确的「数量 + 人物」写法：1girl+1boy、two adults、两位旅客、三人合照。
    同一个数量标签重复出现只算一次（1girl, 1girl 仍是 1 人）；「一对耳朵/一对眼睛」
    这类量词后面不是人物，不算双人。泛泛的合照/群像不压过具体人数。
    返回 None 表示提示词没说人数：不能默认按 1 个硬卡，多脸只降级成 NEED_EYES。
    """
    text = png_positive_text(path, scene_only=True)
    if not text:
        return None
    t = text.casefold()
    # A reference to "the second person" is ordinal, not a request for two people.
    t = re.sub(r"第[一二三四五六七八九十\d]+(?:个|位|名)?", "", t)
    t = re.sub(r"成年(?=女性|男性|男士|女士)", "", t)

    # 1) 英文数字 + 人物标签：2girls / 1boy / 1girl+1boy；同名词取最大，不重复累加。
    tags = {}
    for m in re.finditer(r"(?<![\d.])(\d{1,2})\s*(" + _EN_PEOPLE_NOUNS + r")\b", t):
        n = int(m.group(1))
        if n:
            noun = _canon_en_person(m.group(2))
            tags[noun] = max(tags.get(noun, 0), n)
    total = _people_total(tags)
    if total is not None:
        return total

    # 2) 英文数词 + 人物（two adults / three people），同类重复只取一次。
    counts = {}
    if re.search(r"一男一女|一女一男|一位.{1,30}另一位", t):
        counts["人"] = 2
    for m in re.finditer(r"\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+("
                         + _EN_PEOPLE_NOUNS + r")\b", t):
        noun = _canon_en_person(m.group(2))
        counts[noun] = max(counts.get(noun, 0), _EN_NUM_WORDS[m.group(1)])
    # 3) 中文数量 + 人物：两位旅客 / 三人合照 / 三个人 / 两个成年人。
    cn = r"(" + _CN_PEOPLE_NOUNS + r")"
    for m in re.finditer(r"([一二两俩三四五六七八九十])\s*(?:(?:个|位|名)\s*" + cn
                         + r"|" + cn + r"|(?P<bare_wei>位))", t):
        noun = m.group(2) or m.group(3)
        key = noun or m.group("bare_wei")
        counts[key] = max(counts.get(key, 0), _CN_NUM_WORDS[m.group(1)])
    for m in re.finditer(r"(?<![\d.])(\d{1,2})\s*(?:(?:个|位|名)\s*" + cn
                         + r"|" + cn + r"|(?P<bare_wei>位))", t):
        noun = m.group(2) or m.group(3)
        key = noun or m.group("bare_wei")
        counts[key] = max(counts.get(key, 0), int(m.group(1)))
    total = _people_total(counts)
    if total is not None:
        return total

    # 4) 人多到数不清的群像：不设人数上限，交给 NEED_EYES。
    if re.search(r"多人|群像|一群人|众人|人群|group of", t):
        return None
    # 5) 明确的成对人物（一对情侣）；「一对耳朵/一对眼睛」不是双人，不能只看「一对」。
    if re.search(r"一对(?:情侣|恋人|夫妻|璧人|新人|伴侣|男女|好朋友|朋友|搭档|双胞胎|人(?!耳|眼|手|脚))", t):
        return 2
    for words, count in (
        (("双人", "情侣", "夫妻", "并肩", "同框", "合照"), 2),
        (("三人", "三个人", "三位"), 3),
        (("单人", "独自"), 1),
    ):
        if any(word in t for word in words):
            return count
    if re.search(r"\b(couple|two[- ]shot|two people|both of them|duo)\b", t):
        return 2
    # Only the standalone tag counts. "solo focus" can include other people.
    if (re.search(r"(?:^|[,，;；。\n])\s*solo\s*(?=$|[,，;；。\n])", t)
            and not re.search(r"\bno (?:humans?|people)\b|无人场景", t)):
        return 1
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
    if any(d.get("code") == "exposure" and d.get("borderline") for d in f.get("diagnostics") or []):
        eyes.append("曝光接近阈值，先按原要求确认主体暗部与亮部仍有细节。")
    if (f.get("params") or {}).get("dsh_hand_patch"):
        eyes.append("手部局部修复后须重新看 HAND、腕部接缝和接触点，不能沿用原图确认。")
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
        # 明确多人：默认上限=人数×2；显式 --hands 优先；未知人数不按检测到的多脸放宽。
        hand_limit, multi_people = hand_policy(want_faces, want_hands)
        try:
            required_hands = int(want_hands or 0)
        except (TypeError, ValueError):
            required_hands = 0
        if nh > hand_limit:
            reasons.append("检测到 %d 个高置信度手部候选框（上限 %d）：疑似多手，先查误检" % (nh, hand_limit))
        else:
            if multi_people and nh > 2:
                eyes.append("抓到 %d 只高置信度手（明确多人，上限 %d）：超过 2 只但未超上限，"
                            "需人眼核实每只手分别属于谁，确认没有多出来的手" % (nh, hand_limit))
            if required_hands and nh < required_hands:
                warns.append("手数 %d（要求 %d）：手可能被遮挡或出画（不算缺陷，仅提示）"
                             % (nh, required_hands))
        if hands_low:
            warns.append("另有 %d 个低置信度疑似手框（%s）按误检忽略，不算多手"
                         % (len(hands_low), "、".join("%.2f" % float(h.get("conf") or 0)
                                                      for h in hands_low)))
        if 0 < nh <= hand_limit:
            warns.append("检测到 %d 个高置信度手部候选框，先排除脖颈或脚部误检。**指头几根机器数不了**（本机无手部关键点模型），"
                         "必须看拼版 HAND 块逐指数——多一根/粘连都算废图" % nh)

        # 预筛的 flags 是「提示」不是判决：脸/手数量结论一律以本函数为准。预筛若没拿到
        # 同一份人数/手数约定（或还是旧版），它写的计数结论可能与这里相反，直接丢弃；
        # 零检出、低置信度等纯信息提示照常带出，避免同一个包里既要求核实又写重画。
        legacy_count_flags = ("疑似多手，重画", "确认是否多人，单人图出现多脸=重画")
        for flag in p.get("flags") or []:
            text_flag = str(flag)
            if any(mark in text_flag for mark in legacy_count_flags):
                continue
            if text_flag.startswith("检测到") and ("张脸" in text_flag or "只手" in text_flag):
                continue
            warns.append("预筛：" + text_flag)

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
                    help="手数约定；显式值优先于默认多手上限。默认 0＝上限按明确人数×2"
                         "（未知人数/单人按 2），手被遮挡/出画只提示，明确多人抓到 3~上限 只需人眼核实归属")
    ap.add_argument("--no-prescreen", action="store_true", help="跳过 YOLO 预筛")
    ap.add_argument("--sheet", action="store_true", help="额外出结构拼版（九宫格及按检测框放大的局部，按原比例显示）")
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
                    help="记「这张图的结构拼版已经真的送到眼前」（comfy_audit 出图后调用）。"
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
        # 脸数期望：显式 --faces 优先；没给就按正向提示词推断（中英文都认）。
        # 推断不出来是 None＝不设硬上限（未知人数不能默认按 1 卡）。
        prompt_text = png_positive_text(path)
        want_faces = args.faces if args.faces is not None else expected_faces(path)
        crop = crop_intent(prompt_text)
        # 预筛和总检用同一份人数/手数约定，提示才不会互相打架。
        # The CPU pixel check and detector read the same finished PNG independently.
        with ThreadPoolExecutor(max_workers=1) as worker:
            pixels = worker.submit(fish, path, args.style, args.ignore_size, args.profile)
            p = None if args.no_prescreen else prescreen(path, args.conf, want_faces, args.hands)
            f = pixels.result()
        verdict, reasons, warns = judge(f, p, want_faces, args.hands, crop)
        # Two hand detections may be a grip and a hand far away from the object.
        handoff = ((f.get("params") or {}).get("dsh_spatial_pose") == "handoff_box"
                   or needs_handoff_review(prompt_text, want_faces))
        if handoff and verdict != "FAIL":
            verdict = "NEED_EYES"
            warns.append("多人交接待复核：对照原要求检查场景、双方站位和递接方向，看 CENTER 和 HAND 确认各自的手与同一件道具的关系。")
        # 2026-12-03：技术分只说明「画质干净」，管不了解剖和构图。
        # 露骨图一律不给自动 PASS——必须人眼过九宫格，机器只负责把可疑的拦下来。
        sha = file_sha256(path)
        prev = read_record(sha) or {}
        # A review requirement follows the exact PNG even when the next caller
        # omits the flag. An edited PNG has a new hash and no inherited approval.
        explicit = bool(args.explicit or prev.get("explicit") or has_review_marker(prompt_text)
                        or str((f.get("params") or {}).get("dsh_parent_explicit")) == "1")
        if verdict != "FAIL" and explicit:
            verdict = "NEED_EYES"
            warns.append("成人向插画需逐块复核。核对画风、面部明暗、关节连接、手指与遮挡。技术分 %s 不能确认结构正确。" % f.get("score"))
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
        rec = {
            "file": os.path.basename(path),
            "path": path,
            "sha256": sha,
            "size": f.get("size"),
            "score": f.get("score"),
            "style": f.get("style"),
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
        if explicit and want_faces == 1:
            rec["warns"][:0] = portrait_warns(prompt_text, f)
        palette_note = background_review(prompt_text, f)
        if palette_note:
            rec["backgroundReview"] = palette_note
            # Existing clients and the on-disk ledger consume warns. Add this
            # only after grading, so a color cue never changes the verdict.
            rec["warns"].insert(0, palette_note)
        rec["handoff"] = handoff
        # Persist only detector coordinates for the same image hash, never a prompt or reference.
        for key, field in (("faces", "faceBoxes"), ("hands", "handBoxes")):
            rec[field] = [d["box"] for d in (p or {}).get(key) or []
                          if isinstance(d, dict) and d.get("box")
                          and (key == "faces" or float(d.get("conf") or 0) >= .5)][:4]
        if hand_box_conflict(prompt_text, f.get("size") or (p or {}).get("size"), rec["handBoxes"]):
            warns.insert(0, "指定手位与底部 HAND 框冲突，可能误认双脚。对照全图和 FEET，不要在该框修手。")
            if verdict != "FAIL":
                verdict = rec["verdict"] = "NEED_EYES"
        if args.sheet or explicit:
            rec["sheet"] = sheet(path, rec["handBoxes"], rec["faceBoxes"], handoff)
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
                print("       拼版：%s（九宫格、固定分区及检测到的脸手）" % r["sheet"])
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

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""lora_sync — 让三张 LoRA 表跟磁盘对齐，并自动认角色。

管三张表（各管一段，别混）：
  state/lora-meta.json     底座 / 触发词 / 原始名（comfy_flow 判定用）
  state/lora-aliases.json  显示名 + 名字解析（comfy_flow catalog / --lora 用）
  state/lora-cn.json       中文显示名（桥接 /api/loras/list 给大肥鱼看的那张）

每张表都做：清掉文件已不存在的残留 → 给磁盘上有但表里没有的补上。

认角色三种来源，优先级从高到低：
  1. safetensors 头里 ss_output_name 自带的中文（国内作者常写「KC-ill-鸣潮-绯雪」）
  2. Civitai by-hash 查到的官方模型名（--civitai 才联网）
  3. 文件名兜底，标成「未标注」提醒手工补

用法：
    python tools/lora_sync.py                # 扫本地，三表对齐（不联网）
    python tools/lora_sync.py --civitai      # 额外联网查 Civitai 认角色
    python tools/lora_sync.py --find 赞妮     # 查本地有没有这个角色
    python tools/lora_sync.py --dry-run      # 只看会改什么
    python tools/lora_sync.py --json         # 机器可读
"""
import hashlib
import json
import os
import re
import struct
import sys
import time
import tempfile
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, "state")
META_FILE = os.path.join(STATE, "lora-meta.json")
ALIAS_FILE = os.path.join(STATE, "lora-aliases.json")
CN_FILE = os.path.join(STATE, "lora-cn.json")
CFG_FILE = os.path.join(ROOT, "config.json")
DEFAULT_DIRS = [
    "F:/Comfy-Desktop/ComfyUI-Shared/models/loras",
    "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/models/loras",
]
EXT = ".safetensors"
TAG_LIMIT = 14
CIVITAI = "https://civitai.com/api/v1/model-versions/by-hash/"
CIVITAI_TIMEOUT = 25

# 作品名 → 中文简称。Civitai 只给英文，这一步是唯一需要人维护的映射。
SERIES_ZH = {
    "wuthering waves": "鸣潮",
    "wuwa": "鸣潮",
    "genshin impact": "原神",
    "genshin": "原神",
    "honkai: star rail": "星穹铁道",
    "honkai star rail": "星穹铁道",
    "star rail": "星穹铁道",
    "honkai impact": "崩坏3",
    "zenless zone zero": "绝区零",
    "arknights: endfield": "终末地",
    "endfield": "终末地",
    "arknights": "明日方舟",
    "blue archive": "蔚蓝档案",
    "fate": "Fate",
    "front innocent": "Front Innocent",
    "azur lane": "碧蓝航线",
    "nikke": "妮姬",
    "umamusume": "赛马娘",
}

# 原始名是这些词的，一律不当别名——它们是占位符不是名字
GENERIC_NAMES = {
    "lora", "loha", "lycoris", "test", "model", "untitled", "new", "temp", "tmp",
    "final", "output", "outputs", "sdxl", "xl", "ill", "illustrious", "sd", "anime",
    "character", "char", "style", "my", "lora1", "lora2",
}


def load_json(path, default):
    try:
        with open(path, encoding="utf-8-sig") as f:
            value = json.load(f)
    except FileNotFoundError:
        return default
    except (OSError, json.JSONDecodeError) as e:
        raise RuntimeError("拒绝覆盖不可读取的 JSON 表 %s：%s" % (path, e)) from e
    if not isinstance(value, type(default)):
        raise RuntimeError("JSON 表结构不正确：%s" % path)
    return value


def save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp_path, path)
    finally:
        try:
            os.unlink(temp_path)
        except FileNotFoundError:
            pass


def lora_dir():
    try:
        cfg = load_json(CFG_FILE, {})
    except RuntimeError:
        cfg = {}
    for cand in (cfg.get("loraDir"), (cfg.get("imageGen") or {}).get("loraDir")):
        if cand and os.path.isdir(cand):
            return cand
    for d in DEFAULT_DIRS:
        if os.path.isdir(d):
            return d
    return DEFAULT_DIRS[0]


def read_header(path, full=False):
    try:
        with open(path, "rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            if n <= 0 or n > 200 * 1024 * 1024:
                return {}
            return json.loads(f.read(n).decode("utf-8")).get("__metadata__") or {}
    except Exception:
        return {}


def top_tags(md, limit=TAG_LIMIT):
    raw = md.get("ss_tag_frequency")
    if not raw:
        return ""
    try:
        merged = {}
        for tags in json.loads(raw).values():
            for tag, cnt in tags.items():
                merged[tag] = merged.get(tag, 0) + cnt
        return ", ".join(t for t, _ in sorted(merged.items(), key=lambda kv: -kv[1])[:limit])
    except Exception:
        return ""


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def civitai_lookup(sha):
    """按文件 SHA256 查 Civitai；查不到 / 401 / 超时一律返回 None，不抛。"""
    try:
        req = urllib.request.Request(CIVITAI + sha, headers={"User-Agent": "lora-sync/1.0"})
        with urllib.request.urlopen(req, timeout=CIVITAI_TIMEOUT) as r:
            d = json.loads(r.read().decode("utf-8"))
    except Exception:
        return None
    model = d.get("model") or {}
    return {
        "modelId": d.get("modelId"),
        "versionId": d.get("id"),
        "name": model.get("name") or d.get("name") or "",
        "baseModel": d.get("baseModel") or "",
        "trainedWords": d.get("trainedWords") or [],
    }


# ── 中文名二次匹配（2026-12-03）──────────────────────────────────────────
# Civitai 官方名多数是英文（"Nahida" / "Cantarella"），自动建表只能落到英文名。
# 这里做第二跳：英文名 → AniList 角色库（结构化，name.full 能精确对上英文名）
# 拿中文原名与作品名；AniList 只给日文原名时，再用萌娘百科站内搜索兜底。
# 都不中的不编，写进 state/lora-cn-pending.json 等人工过。
UA = "lora-sync/1.0"
ZH_NEG_TTL = 7 * 86400  # 负结果缓存 7 天后重试
ANILIST_URL = "https://graphql.anilist.co"
MOEGIRL_API = "https://zh.moegirl.org.cn/api.php"
ZH_TIMEOUT = 12
ANILIST_QUERY = """
query ($search: String!) {
  Page(perPage: 6) {
    characters(search: $search) {
      name { full native alternative }
      media(perPage: 3, sort: POPULARITY_DESC) { nodes { title { native romaji english } } }
    }
  }
}
"""


def _han(s):
    return "".join(re.findall(r"[\u4e00-\u9fff]", str(s or "")))


def _kana(s):
    return re.search(r"[\u3040-\u30ff]", str(s or "")) is not None


def _norm_key(s):
    return re.sub(r"[\s\-_.·・()（）\[\]]+", "", str(s or "").lower())


def _http_json(url, payload=None, timeout=ZH_TIMEOUT):
    try:
        if payload is None:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
        else:
            req = urllib.request.Request(
                url, data=json.dumps(payload).encode("utf-8"),
                headers={"User-Agent": UA, "content-type": "application/json", "accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception:
        return None


def anilist_character(en_name):
    """英文名 → {native, full, works[]}；必须有相关性（名字双向包含）才算命中，防 AniList 模糊搜索返回无关角色。"""
    data = _http_json(ANILIST_URL, {"query": ANILIST_QUERY, "variables": {"search": en_name}})
    nodes = (((data or {}).get("data") or {}).get("Page") or {}).get("characters") or []
    needle = _norm_key(en_name)
    if not needle:
        return None
    for c in nodes:
        nm = c.get("name") or {}
        pool = [nm.get("full"), nm.get("native")] + list(nm.get("alternative") or [])
        ok = any(x and _same_name(x, en_name) for x in pool)
        if not ok:
            continue
        works = []
        for m in ((c.get("media") or {}).get("nodes") or []):
            t = (m.get("title") or {}).get("native") or (m.get("title") or {}).get("romaji") or ""
            if t:
                works.append(str(t))
        return {"native": str(nm.get("native") or ""), "full": str(nm.get("full") or ""), "works": works}
    return None


def _fetch_text(url, timeout=ZH_TIMEOUT):
    # 萌娘百科对「伪装成完整 Chrome」的 UA 直接 403，短 UA 反而放行（实测 2026-12-03）。
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


BAD_TITLE = ("列表", "消歧义", "分类", "讨论", "模板", "帮助", "索引", "译名对照", "作品一览")


def moegirl_titles(kw, limit=5):
    """萌娘百科站内搜索（HTML 页；它的 MediaWiki API 对匿名调用返回 action-notallowed）。"""
    q = urllib.parse.urlencode({"search": kw, "fulltext": "1", "ns0": "1"})
    try:
        html = _fetch_text("https://zh.moegirl.org.cn/index.php?" + q)
    except Exception:
        return []
    out = []
    for _href, title in re.findall(r'<div class="mw-search-result-heading"><a href="([^"]+)" title="([^"]+)"', html):
        t = str(title)
        if not _han(t) or "/" in t or t.lower().endswith(".css"):
            continue
        if any(x in t for x in BAD_TITLE):
            continue
        t = re.sub(r"\s*[（(][^）)]*[）)]\s*$", "", t).strip()
        if 2 <= len(t) <= 12 and t not in out:
            out.append(t)
        if len(out) >= limit:
            break
    return out


def moegirl_verify(titles, en_name, tries=3):
    """候选条目逐个打开，正文里出现这个英文名才认——防止「搜到个角色就叫它对」。"""
    needle = str(en_name or "").strip().lower()
    if not needle:
        return ""
    flat = needle.replace(" ", "").replace("-", "")
    for t in titles[:tries]:
        try:
            html = _fetch_text("https://zh.moegirl.org.cn/" + urllib.parse.quote(t))
        except Exception:
            continue
        low = html[:40000].lower()
        if needle in low or (flat and flat in low.replace(" ", "").replace("-", "")):
            return t
    return ""


def moegirl_name(en_name):
    titles = moegirl_titles(en_name)
    if not titles:
        return ""
    return moegirl_verify(titles, en_name)


def _same_name(a, b):
    na, nb = _norm_key(a), _norm_key(b)
    if not na or not nb:
        return False
    if na == nb or na in nb or nb in na:
        return True
    # 词序不同也算同一个：「Hu Tao」 vs AniList 的 "Tao Hu"
    return sorted(na) == sorted(nb)


NOISE_TOKENS = {
    "illustrious", "illustriousxl", "noobai", "noob", "pony", "sdxl", "sd15", "xl", "lora", "loha",
    "locon", "nochekaiser", "officialart", "official", "ingame", "game", "art", "style",
    "final", "fixed", "test", "v1", "v2", "v3", "v4", "v5", "ver", "version", "model",
}


def name_candidates(fn, civ):
    """从 Civitai 名 / trainedWords / 文件名抽「可能是角色名」的候选，供二次匹配逐个试。

    文件名的坑：genshin-nahida-ingame-illustriousxl-lora-nochekaiser 整串丢进搜索等于没搜。
    所以先按分隔符切词，去掉训练器/版本/画风类噪声，再**去掉作品名**（SERIES_ZH 的键，
    例如 genshin / honkai / wuthering），剩下的才是角色名。
    """
    out = []

    def add(x):
        x = re.sub(r"\s*[（(].*$", "", str(x or "")).strip()
        x = re.sub(r"\s+", " ", x).strip()
        low = x.lower()
        if len(x) >= 3 and _han(x) == "" and low not in [y.lower() for y in out]:
            out.append(x)

    civ = civ or {}
    add(re.sub(r"\s*[|｜].*$", "", str(civ.get("name") or "")))
    for w in (civ.get("trainedWords") or [])[:2]:
        add(w)
    stem = re.sub(r"\.safetensors$", "", str(fn), flags=re.I)
    parts = [p for p in re.split(r"[-_.\s]+", stem) if p]
    series_keys = set(SERIES_ZH.keys())
    core = []
    for p in parts:
        low = p.lower()
        if low in NOISE_TOKENS or low in series_keys:
            continue
        if re.fullmatch(r"v?\d+(\.\d+)?", low):
            continue
        core.append(p)
    if core:
        add(" ".join(core))
    for p in core:
        if len(p) >= 4:
            add(p)
    return out

def zh_lookup(en_name):
    """英文角色名 → (中文名, 作品中文名, 来源)。查不到返回三个空串，绝不瞎猜。

    顺序：萌娘百科（中文圈角色名的权威，且用条目正文校验）→ AniList（结构化角色库，
    英文名能精确对上，中文原名 + 作品名一起给）。
    """
    en = re.sub(r"\s*[|｜].*$", "", str(en_name or "")).strip()
    en = re.sub(r"\s*[（(].*$", "", en).strip()
    if len(en) < 3 or _han(en):
        return ("", "", "")
    c = anilist_character(en)
    if c:
        native = c["native"]
        if _han(native) and not _kana(native):
            work = ""
            for w in c["works"]:
                if _han(w) and not _kana(w):
                    work = w
                    break
            return (native, work, "anilist")
        got = moegirl_name(c["full"] or en)
        if got:
            return (got, "", "moegirl")
        return ("", "", "")
    got = moegirl_name(en)
    if got:
        return (got, "", "moegirl")
    return ("", "", "")


def series_of(*texts):
    blob = " ".join(str(t).lower() for t in texts if t)
    for key, zh in SERIES_ZH.items():
        if key in blob:
            return zh
    return ""


def clean_alias(name, stem):
    """原始名收拾成短标识；占位符或不够短一律不加。"""
    if not name:
        return ""
    s = re.sub(r"\.safetensors$", "", str(name), flags=re.I).strip().strip(" _-.")
    if len(s) < 3 or len(s) > 32 or s.lower() in GENERIC_NAMES:
        return ""
    if not re.search(r"[A-Za-z]{3}", s):
        return ""
    if len(s) > len(stem) - 4:
        return ""
    return s


def pick_civ_name(civ_name, series=""):
    """从 Civitai 名里挑出角色名。

    作者常用「作品 | 角色 | English work | English character」这种四段式，
    以前按**第一个** `|` 一刀切，遇到「绝区零 | 大挽昼·艾尔妲·挽昼 | Zenless…」
    就只剩作品名，最后落成「角色·绝区零（绝区零）」（2026-12-06 实测踩到）。
    所以逐段过筛：先跳过作品名段，再优先带中文的段，都不行才退回第一段。
    """
    segs = [s.strip(" 　") for s in re.split(r"[|｜]", str(civ_name or ""))]
    segs = [s for s in segs if s]
    if not segs:
        return ""
    series_vals = {v for v in SERIES_ZH.values() if v}
    series_keys = {k.lower() for k in SERIES_ZH}

    def is_series(s):
        t = s.strip(" 　")
        if not t:
            return True
        if series and t == series:
            return True
        if t in series_vals or t.lower() in series_keys:
            return True
        return False

    for s in segs:
        if not is_series(s) and _han(s):
            return s
    for s in segs:
        if not is_series(s):
            return s
    return segs[0]


def derive_cn(fn, md, civ):
    """给磁盘上的 LoRA 起一个中文显示名。格式沿用现有表：角色·X（作品） / 风格·X。"""
    stem = re.sub(r"\.safetensors$", "", fn, flags=re.I)
    out_name = md.get("ss_output_name") or ""
    # 1) 原始名里自带中文，最可信
    cjk = "".join(re.findall(r"[\u4e00-\u9fff]{2,}", str(out_name)))
    series = series_of(out_name, fn, (civ or {}).get("name"), " ".join((civ or {}).get("trainedWords") or []))
    if cjk:
        return "角色·%s（%s）" % (cjk, series) if series else "角色·%s" % cjk
    # 2) Civitai 官方名
    if civ and civ.get("name"):
        nm = pick_civ_name(civ["name"], series)
        nm = re.sub(r"\.(safetensors|ckpt)$", "", nm, flags=re.I).strip()
        if nm and len(nm) <= 40:
            return "角色·%s（%s）" % (nm, series) if series else "角色·%s" % nm
    # 3) 兜底：留个记号，提醒手工补
    return ""


def main():
    # Windows 控制台默认 GBK，Civitai 名字里带「・」这类字符会直接把打印崩掉，
    # 而崩溃发生在写盘之后——数据已经改了却看不到报告。强制 UTF-8 + replace。
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    args = sys.argv[1:]
    dry = "--dry-run" in args
    no_alias = "--no-alias" in args
    use_civ = "--civitai" in args
    as_json = "--json" in args
    find = None
    if "--find" in args:
        i = args.index("--find")
        if i + 1 < len(args):
            find = args[i + 1]

    d = lora_dir()
    if not os.path.isdir(d):
        print("[lora_sync] LoRA 目录不存在: %s" % d)
        return 1
    # 递归收集：LoRA 按「角色/作品」「非角色/用途」分了子目录，
    # 只扫一层会漏掉全部子目录。表的键统一用 basename，搬来搬去不用改表。
    rel_map = {}
    for dirpath, dirnames, filenames in os.walk(d):
        dirnames[:] = [x for x in dirnames if not x.startswith(".")]
        for fn in filenames:
            if fn.lower().endswith(EXT):
                rel = os.path.relpath(os.path.join(dirpath, fn), d).replace("\\", "/")
                rel_map.setdefault(fn, rel)
    disk = sorted(rel_map)
    disk_set = set(disk)

    meta = load_json(META_FILE, {})
    aliases = load_json(ALIAS_FILE, {})
    cn = load_json(CN_FILE, {})

    # ---- 键名归一 + 清残留（三表都做）----
    def norm_keys(tbl):
        out = {}
        for k, v in tbl.items():
            if k in disk_set:
                out[k] = v
            else:
                for f in disk:
                    if f.lower().startswith(str(k).lower()) and f not in out:
                        out[f] = v
                        break
        return out

    meta, aliases, cn = norm_keys(meta), norm_keys(aliases), norm_keys(cn)
    stale = {
        "meta": sorted(k for k in meta if k not in disk_set),
        "aliases": sorted(k for k in aliases if k not in disk_set),
        "cn": sorted(k for k in cn if k not in disk_set),
    }
    for tbl, key in ((meta, "meta"), (aliases, "aliases"), (cn, "cn")):
        for k in stale[key]:
            tbl.pop(k, None)

    # ---- --find：查本地有没有这个角色 ----
    if find:
        kw = find.casefold()
        hits = []
        for f in disk:
            blob = " ".join([
                f.lower(), str((cn.get(f)) or "").lower(), str((aliases.get(f) or {}).get("label") or "").lower(),
                str((meta.get(f) or {}).get("name") or "").lower(), str((meta.get(f) or {}).get("triggers") or "").lower(),
            ])
            if kw in blob:
                hits.append({"file": f, "cn": cn.get(f, ""), "label": (aliases.get(f) or {}).get("label", ""),
                             "base": (meta.get(f) or {}).get("base", "")})
        if as_json:
            print(json.dumps({"find": find, "hits": hits}, ensure_ascii=False, indent=1))
        elif hits:
            print("[lora_sync] 「%s」本地命中 %d 条：" % (find, len(hits)))
            for h in hits:
                print("  %-30s %-22s %s" % (h["cn"] or h["label"] or "(未标注)", h["base"], h["file"]))
        else:
            print("[lora_sync] 本地没有「%s」的 LoRA（三表都查过了）" % find)
        return 0

    # ---- 补元数据 / 认角色 ----
    added_meta, civ_hits, civ_miss = [], [], []
    for fn in disk:
        ent = meta.get(fn) or {}
        need_meta = not ent
        path = os.path.join(d, rel_map.get(fn, fn))
        md = None
        if need_meta or not ent.get("name") or not ent.get("triggers") or (use_civ and not ent.get("civitai")):
            md = read_header(path)
        if need_meta:
            md = md if md is not None else read_header(path)
            ent = {"base": md.get("ss_base_model_version") or "unknown",
                   "triggers": top_tags(md), "name": md.get("ss_output_name") or ""}
            meta[fn] = ent
            added_meta.append(fn)
        else:
            if not ent.get("name") and md:
                ent["name"] = md.get("ss_output_name") or ""
            if not ent.get("triggers") and md:
                ent["triggers"] = top_tags(md)
        if use_civ and not ent.get("civitai") and not ent.get("civitaiSkip"):
            sha = ent.get("sha256")
            if not sha:
                sha = file_sha256(path)
                ent["sha256"] = sha
            civ = civitai_lookup(sha)
            if civ:
                ent["civitai"] = civ
                civ_hits.append("%s -> %s" % (fn[:40], civ.get("name", "")[:44]))
            else:
                civ_miss.append(fn)

    # ---- 触发词二次兜底：文件头没有标签表的（qwen 系、早期训练器常见），用 Civitai 官方 trainedWords ----
    tw_filled = []
    for fn in disk:
        ent = meta.get(fn) or {}
        if (ent.get("triggers") or "").strip():
            continue
        # Civitai 的 trainedWords 常带尾逗号（"orgasm_face,,"），不收拾会拼出 ",, " 这种脏词
        tw = [str(x).strip().strip(",，").strip() for x in ((ent.get("civitai") or {}).get("trainedWords") or [])]
        tw = [x for x in tw if x]
        if not tw:
            continue
        ent["triggers"] = ", ".join(dict.fromkeys(tw))[:400]
        tw_filled.append("%s -> %s" % (fn[:38], ent["triggers"][:46]))

    # ---- 补别名（只写 label）----
    added_alias = []
    if not no_alias:
        for fn in disk:
            if fn in aliases:
                continue
            ent = meta.get(fn) or {}
            cand = clean_alias(ent.get("name") or "", re.sub(r"\.safetensors$", "", fn, flags=re.I))
            if not cand:
                continue
            aliases[fn] = {"label": cand}
            added_alias.append("%s -> %s" % (cand, fn[:40]))

    # ---- 补中文名 ----
    added_cn = []
    for fn in disk:
        if cn.get(fn):
            continue
        ent = meta.get(fn) or {}
        md = read_header(os.path.join(d, rel_map.get(fn, fn)))
        name = derive_cn(fn, md, ent.get("civitai"))
        if not name:
            continue
        cn[fn] = name
        added_cn.append("%s -> %s" % (name, fn[:40]))

    # ---- 中文名二次匹配：只有英文名的角色卡，去 AniList / 萌娘百科捞中文 ----
    # 只碰「角色」类：非角色目录、以及 风格/姿势/服装/解剖/视频 前缀的一律跳过，
    # 免得把 "Korean Beauty" 这种画质 LoRA 匹配成某个动漫角色。
    ZH_CACHE_FILE = os.path.join(os.path.dirname(CN_FILE), "lora-zh-cache.json")
    ZH_PENDING_FILE = os.path.join(os.path.dirname(CN_FILE), "lora-cn-pending.json")
    zh_upgraded, zh_pending = [], {}
    use_zh = ("--no-zh" not in args) and (use_civ or "--zh" in args)
    if use_zh:
        cache = load_json(ZH_CACHE_FILE, {})
        NON_CHAR = ("风格", "画风", "画质", "姿势", "表情", "服装", "解剖", "视频", "其他")
        for fn in disk:
            if rel_map.get(fn, "").startswith("非角色/"):
                continue
            label = cn.get(fn) or ""
            body = label.split("·", 1)[1] if "·" in label else label
            body = re.sub(r"（[^）]*）\s*$", "", body).strip()
            if body.startswith(NON_CHAR):
                continue
            if body and _han(body):
                continue  # 已经是中文名，不动
            ent = meta.get(fn) or {}
            civ = ent.get("civitai") or {}
            cands = name_candidates(fn, civ)
            hit = None
            for en in cands[:4]:
                key = en.lower()
                cached = cache.get(key)
                r = cached if isinstance(cached, dict) else None
                # 正结果永久留着；负结果（没匹配上）只保留 7 天，
                # 否则一次搜不到就永远不再重试，源站补了条目也用不上。
                if r is not None and not r.get("zh") and (time.time() - float(r.get("at") or 0)) > ZH_NEG_TTL:
                    r = None
                if r is None:
                    zn, wk, via = zh_lookup(en)
                    r = {"zh": zn, "work": wk, "via": via, "at": time.time()}
                    cache[key] = r
                if r.get("zh"):
                    hit = (en, r)
                    break
            if hit:
                en, r = hit
                series = series_of(civ.get("name"), " ".join(civ.get("trainedWords") or []), fn) or (r.get("work") or "")
                new_label = ("角色·%s（%s）" % (r["zh"], series)) if series else ("角色·%s" % r["zh"])
                if new_label != label:
                    cn[fn] = new_label
                    zh_upgraded.append("%s -> %s [%s]" % (fn[:36], new_label, r.get("via")))
            else:
                zh_pending[fn] = {"label": label or "", "candidates": cands[:3],
                                  "reason": "AniList/萌娘百科均未匹配到中文名"}
        if not dry:
            save_json(ZH_CACHE_FILE, cache)
            save_json(ZH_PENDING_FILE, zh_pending)

    if not dry:
        save_json(META_FILE, meta)
        save_json(ALIAS_FILE, aliases)
        save_json(CN_FILE, cn)

    report = {
        "dir": d, "disk": len(disk), "applied": not dry,
        "stale_removed": {k: v for k, v in stale.items()},
        "meta_added": added_meta, "alias_added": added_alias, "cn_added": added_cn,
        "triggers_from_civitai": tw_filled,
        "civitai_hits": civ_hits, "civitai_miss": civ_miss,
        "totals": {"meta": len(meta), "aliases": len(aliases), "cn": len(cn)},
        "cn_missing": [f for f in disk if not cn.get(f)],
        "zh_upgraded": zh_upgraded, "zh_pending": zh_pending,
    }
    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=1))
        return 0
    print("[lora_sync] %s  %s" % ("DRY-RUN" if dry else "APPLIED", d))
    print("  磁盘 %d ｜ meta %d ｜ 别名 %d ｜ 中文名 %d" %
          (len(disk), len(meta), len(aliases), len(cn)))
    print("  清残留: meta %d / 别名 %d / 中文名 %d" %
          (len(stale["meta"]), len(stale["aliases"]), len(stale["cn"])))
    if tw_filled:
        print("  用 Civitai trainedWords 补触发词 %d 条" % len(tw_filled))
        for x in tw_filled:
            print("    ~ %s" % x)
    if added_meta:
        print("  补元数据 %d 条" % len(added_meta))
    if added_alias:
        print("  补别名 %d 条" % len(added_alias))
        for x in added_alias:
            print("    + %s" % x)
    if civ_hits:
        print("  Civitai 认到 %d 条" % len(civ_hits))
        for x in civ_hits:
            print("    = %s" % x)
    if civ_miss:
        print("  Civitai 查不到 %d 条（未收录/需登录）" % len(civ_miss))
        for x in civ_miss:
            print("    ? %s" % x[:56])
    if added_cn:
        print("  补中文名 %d 条" % len(added_cn))
        for x in added_cn:
            print("    + %s" % x)
    if zh_upgraded:
        print("  二次匹配补中文名 %d 条（AniList / 萌娘百科）" % len(zh_upgraded))
        for x in zh_upgraded:
            print("    ~ %s" % x)
    if zh_pending:
        print("  仍待人工 %d 条（已写 state/lora-cn-pending.json）" % len(zh_pending))
        for f in list(zh_pending)[:6]:
            print("    ? %s" % f[:60])
    if report["cn_missing"]:
        print("  仍未标注中文名 %d 条（原始名里没中文、Civitai 也没查到，需手工补）:" % len(report["cn_missing"]))
        for x in report["cn_missing"]:
            print("    - %s" % x)
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Costume-independent visual cues. Never copy a model's complete training prompt.

Curated cards live in tools/lora_cards.json; runtime edits from the console are
stored in state/lora-card-overrides.json and merged on top (field by field)."""
import json
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
CARDS_FILE = os.environ.get("QQB_LORA_CARDS_FILE") or os.path.join(_HERE, "lora_cards.json")
CARD_OVERRIDES_FILE = os.environ.get("QQB_LORA_CARD_OVERRIDES") or os.path.join(_ROOT, "state", "lora-card-overrides.json")

COLORS = r"(?:black|brown|blonde?|white|purple|violet|lavender|pink|red|blue|green|grey|gray|silver|yellow|orange|gold(?:en)?|amber|teal|multicolored|two-tone|auburn|turquoise|crimson|navy)"

EXCLUSIONS = (
    (r"fox ears|mouse ears", r"\banimal ears\b"),
    (r"\btail$", r"\btail\b"),
    (r"hair flower|hair ornament|hairclip", r"\bhair (?:ornament|accessories|flower)\b"),
    (r"braid", r"\bbraids?\b"),
    (r"mole under eye", r"\bmole\b"),
)
CONFLICTS = (
    (rf"(?:{COLORS}|streaked) hair$", rf"\b{COLORS} (?:\w+ )?hair\b|[红黄蓝绿紫粉金灰白黑银]发|发色|bald"),
    (rf"^(?:{COLORS} eyes|heterochromia)$", rf"\b{COLORS} eyes?\b|heterochromia|closed eyes|[红黄蓝绿紫粉金灰白黑银]瞳|瞳色|闭眼"),
    (r"hair|braid|bangs|twintails|ponytail|sidelocks", r"\bbald\b|光头"),
    (r"long hair|braid|twintails|ponytail", r"\b(?:(?:short|medium)(?: [\w-]+){0,2} hair|bob cut|pixie cut|buzz cut)\b|短发"),
    (r"short hair", r"\b(?:long|medium)(?: [\w-]+){0,2} hair\b|长发"),
    (r"braid|twintails|ponytail|low-tied", r"hair down|loose hair|ponytail|twintails|braids?|披发|散发|马尾|编发"),
    (r"bangs|hair between eyes", r"forehead|bangs|slicked back|刘海|露额"),
    (r"ears", r"\b(?:human|fox|cat|dog|wolf|rabbit|animal|mouse|pointy) ears\b|人耳|兽耳|狐耳|猫耳"),
    (r"hair ornament|hair flower|hairclip", r"hair ornament|hair flower|hairclip|no accessories|发饰|发夹"),
    (r"\btail$", r"\btail\b|尾巴|upper body|waist up|headshot|portrait|close.up|半身|头像|特写"),
    (r"black blindfold|bandage over one eye", r"\b(?:eyes?|gaze|looking at viewer)\b|双眼|眼神"),
    (r"eyes|mole under eye|hair between eyes", r"\b(?:faceless|from behind|back view|blindfold|covered eyes)\b|背影|蒙眼"),
)
ACCESSORY_TAG_RE = r"ornament|flower|clips?|glasses|hairpins?|\bpins?\b|earrings?|chokers?|necklace|jewelry|bracelet"


def _read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _split_tags(value):
    if isinstance(value, (list, tuple)):
        out = []
        for item in value:
            out.extend(_split_tags(item))
        return out
    if not isinstance(value, str):
        return []
    return [part.strip() for part in re.split(r"[,，;；\n]+", value) if part.strip()]


def _dedupe(tags):
    seen, out = set(), []
    for tag in tags:
        key = tag.casefold()
        if key not in seen:
            seen.add(key)
            out.append(tag)
    return out


def _normalize_variants(raw):
    if isinstance(raw, str):
        raw = _read_json(raw, None)
    if not isinstance(raw, (list, tuple)):
        return []
    out, seen = [], set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        trigger = str(item.get("trigger") or "").strip()
        aliases = _dedupe(_split_tags(item.get("aliases")))
        if not name and trigger:
            name = trigger
        if not name:
            continue
        key = name.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "name": name,
            "trigger": trigger,
            "aliases": aliases,
            "identity_add": _dedupe(_split_tags(item.get("identity_add"))),
            "outfit": _dedupe(_split_tags(item.get("outfit"))),
            "notes": str(item.get("notes") or "").strip(),
        })
    return out


def _normalize_card(raw):
    """Only carry keys present in raw so overlays can override one field."""
    if not isinstance(raw, dict):
        return {}
    card = {}
    if "identity" in raw:
        card["identity"] = _dedupe(_split_tags(raw.get("identity")))
    if "outfit" in raw:
        card["outfit"] = _dedupe(_split_tags(raw.get("outfit")))
    if "notes" in raw:
        notes = raw.get("notes")
        card["notes"] = notes.strip() if isinstance(notes, str) else ""
    if "exempt" in raw:
        card["exempt"] = _dedupe(_split_tags(raw.get("exempt")))
    if "aliases" in raw:
        card["aliases"] = _dedupe([str(x).strip() for x in _split_tags(raw.get("aliases")) if str(x).strip()])
    if "triggers" in raw:
        card["triggers"] = _dedupe([str(x).strip() for x in _split_tags(raw.get("triggers")) if str(x).strip()])
    if "recommended_weight" in raw:
        try:
            weight = float(raw.get("recommended_weight"))
            if 0 <= weight <= 2:
                card["recommended_weight"] = round(weight, 3)
        except (TypeError, ValueError):
            pass
    if "weight_range" in raw and isinstance(raw.get("weight_range"), (list, tuple)) and len(raw["weight_range"]) == 2:
        try:
            lo, hi = float(raw["weight_range"][0]), float(raw["weight_range"][1])
            if 0 <= lo <= hi <= 2:
                card["weight_range"] = [round(lo, 3), round(hi, 3)]
        except (TypeError, ValueError):
            pass
    if "outfit_trigger" in raw:
        card["outfit_trigger"] = str(raw.get("outfit_trigger") or "").strip()
    if "avoid" in raw:
        card["avoid"] = _dedupe(_split_tags(raw.get("avoid")))
    if "usage" in raw:
        card["usage"] = str(raw.get("usage") or "").strip()
    if "variants" in raw:
        card["variants"] = _normalize_variants(raw.get("variants"))
    return card


def _card_map(doc):
    if isinstance(doc, dict):
        cards = doc.get("cards")
        if isinstance(cards, dict):
            return cards
        return doc
    return {}


def _load_cards():
    merged = {}
    for doc in (_read_json(CARDS_FILE, {}), _read_json(CARD_OVERRIDES_FILE, {})):
        for key, raw in _card_map(doc).items():
            if not isinstance(key, str):
                continue
            name = os.path.basename(key.replace("\\", "/")).casefold()
            card = _normalize_card(raw)
            if not card:
                continue
            base = merged.setdefault(name, {})
            base.update(card)
    return merged


def reload_cards():
    global _CARDS, LOOKS, COSTUMES
    _CARDS = _load_cards()
    LOOKS = {key: tuple(card["identity"]) for key, card in _CARDS.items() if card.get("identity")}
    COSTUMES = {key: tuple(card["outfit"]) for key, card in _CARDS.items() if card.get("outfit")}
    return _CARDS


reload_cards()


def model_key(name):
    return os.path.basename(str(name).replace("\\", "/")).casefold()


def character_traits(name):
    return LOOKS.get(model_key(name), ())


def normalized(tag):
    tag = re.sub(r":[+-]?(?:\d+(?:\.\d*)?|\.\d+)\)+$", "", tag.strip())
    tag = tag.replace(r"\(", "(").replace(r"\)", ")")
    return " ".join(tag.strip("()[] ").replace("_", " ").casefold().split())


def has_identity(text, trigger):
    # Both escaped and raw franchise parentheses occur in author tags.
    target = normalized(trigger)
    return bool(target) and (target in normalized(text) or
                            any(normalized(t) == target for t in re.split(r"[,，、;\n；]", text)))


def card_issues(name):
    """Structural issues only; canonical appearance is curated by hand."""
    key = model_key(name)
    card = _CARDS.get(key)
    if not card:
        return ["未建角色卡"]
    identity = list(card.get("identity") or ())
    outfit = list(card.get("outfit") or ())
    exempt = {str(x).casefold() for x in (card.get("exempt") or ())}
    issues = []
    if not identity:
        issues.append("缺身份词")
    if identity and not any("hair" in t.casefold() and re.search(r"\b" + COLORS + r"\b", t, re.I)
                          and not re.search(r"\b(?:hair\s*(?:ornament|clip|pins?|accessor(?:y|ies)|flower)|choker|earrings?|ribbons?|bows?|headband|hairband|hairtie|straps?)\b", t, re.I) for t in identity):
        issues.append("缺发色")
    has_eyes = any("eye" in t.casefold() and (re.search(r"\b" + COLORS + r"\b", t, re.I) or "heterochromia" in t.casefold()) for t in identity)
    if identity and "eyes" not in exempt and not has_eyes:
        issues.append("缺瞳色")
    seen, dups = set(), []
    for tag in identity + outfit:
        k = normalized(tag)
        if k in seen:
            dups.append(k)
        seen.add(k)
    if dups:
        issues.append("重复词：" + "、".join(dict.fromkeys(dups)))
    if outfit and not identity:
        issues.append("有服装无身份")
    if "recommended_weight" in card:
        w = card.get("recommended_weight")
        if not isinstance(w, (int, float)) or not (0 <= float(w) <= 2):
            issues.append("推荐权重不合法")
    if "weight_range" in card:
        wr = card.get("weight_range")
        if not isinstance(wr, (list, tuple)) or len(wr) != 2 or not (0 <= float(wr[0]) <= float(wr[1]) <= 2):
            issues.append("权重范围不合法")
    for variant in card.get("variants") or ():
        if not variant.get("trigger"):
            issues.append("形态缺触发词：" + str(variant.get("name") or "?"))
    return issues


def card_info(name):
    key = model_key(name)
    card = _CARDS.get(key) or {}
    has_card = bool(card.get("identity") or card.get("outfit"))
    return {
        "file": key,
        "identity": list(card.get("identity") or ()),
        "outfit": list(card.get("outfit") or ()),
        "notes": card.get("notes", ""),
        "exempt": list(card.get("exempt") or ()),
        "aliases": list(card.get("aliases") or ()),
        "triggers": list(card.get("triggers") or ()),
        "recommended_weight": card.get("recommended_weight"),
        "weight_range": list(card.get("weight_range") or ()),
        "outfit_trigger": card.get("outfit_trigger", ""),
        "usage": card.get("usage", ""),
        "avoid": list(card.get("avoid") or ()),
        "variants": [dict(v) for v in (card.get("variants") or ())],
        "hasTriggers": "triggers" in card,
        "hasCard": has_card,
        "issues": card_issues(key) if has_card else [],
    }


def card_raw(name):
    """Merged card incl. optional fields not covered by card_info()."""
    return dict(_CARDS.get(model_key(name)) or {})


def all_cards():
    return {key: card_info(key) for key in sorted(_CARDS)}


def _phrase_hit(text, phrase):
    k = normalized(phrase or "")
    if not k:
        return False
    if all(ord(c) < 128 for c in k):
        return re.search(r"(?<![a-z0-9])" + re.escape(k) + r"(?![a-z0-9])", text, re.I) is not None
    return k in text


def variant_triggers(prompt, name):
    """Matched form/outfit trigger phrases from the card for this single character."""
    card = _CARDS.get(model_key(name)) or {}
    if not card:
        return []
    text = normalized(prompt)
    out = []
    for variant in card.get("variants") or ():
        trigger = str(variant.get("trigger") or "").strip()
        if not trigger:
            continue
        keys = [variant.get("name")] + list(variant.get("aliases") or [])
        if not any(_phrase_hit(text, key) for key in keys):
            continue
        if _phrase_hit(text, trigger):
            continue
        out.append(trigger)
    return out


def variant_identity(prompt, name):
    """Extra identity traits requested by a matched form/outfit variant."""
    card = _CARDS.get(model_key(name)) or {}
    if not card:
        return []
    text = normalized(prompt)
    out = []
    for variant in card.get("variants") or ():
        keys = [variant.get("name")] + list(variant.get("aliases") or [])
        if not any(_phrase_hit(text, key) for key in keys):
            continue
        out.extend(variant.get("identity_add") or [])
    return list(dict.fromkeys(out))


def single_card(prompt, layers):
    if re.search(r"\b(?:[2-9]\d*\s*(?:girls?|boys?|women|men|people|adults?)|couple|group|(?:two|three) (?:girls?|boys?|people|women|men|adults))\b|双人|合照|两位|两人|多人|群像", prompt.replace("_", " "), re.I):
        return None
    if re.search(r"\b(?:1 ?)?(?:girl|woman)\b", prompt, re.I) and re.search(r"\b(?:1 ?)?(?:boy|man)\b", prompt, re.I):
        return None
    cards = [name for name, w in layers if w > 0 and
             (character_traits(name) or "角色" in str(name).replace("\\", "/").split("/"))]
    return model_key(cards[0]) if len(cards) == 1 else None


def outfit_negative(prompt, negative, layers):
    """Explicit opt-in for a single adult illustration, never for reference editing."""
    terms = COSTUMES.get(single_card(prompt, layers))
    # Only known non-character layers can accompany the selected card.
    unknown = [name for name, w in layers if w > 0 and not character_traits(name)
               and "非角色" not in str(name).replace("\\", "/").split("/")
               and model_key(name) != "add_detail_slider_illustrious_v1.2.safetensors"]
    if not terms or unknown:
        raise SystemExit("当前角色没有独立的原服装清单，或画面有多位角色。请核对单张角色卡。")
    text = normalized(prompt)
    existing = {normalized(t) for t in re.split(r"[,，;；\n]", negative)}
    extras = [t for t in terms if t not in existing and not re.search(
        r"\b" + re.escape(t.split()[-1]) + r"\b", text)]
    if extras:
        import sys
        print("[lora] 已排除原服装 " + ", ".join(extras), file=sys.stderr)
    return ", ".join(filter(None, [negative, *extras]))


def missing_traits(prompt, negative, layers):
    """For one subject only. Explicit substitutions and exclusions win over defaults."""
    card = single_card(prompt, layers)
    if not card:
        return []
    text = normalized(prompt)
    excluded = normalized(negative or "")
    result = []
    tags = list(character_traits(card))
    for tag in variant_identity(prompt, card):
        if tag not in tags:
            tags.append(tag)
    for tag in tags:
        if normalized(tag) in text or normalized(tag) in excluded:
            continue
        if re.search(r"\b(?:without|no|remove) (?:any )?(?:accessories|jewelry|ornaments)\b|不要饰品", text) and re.search(ACCESSORY_TAG_RE, tag):
            continue
        if any(re.search(kind, tag) and re.search(rule, excluded) for kind, rule in EXCLUSIONS):
            continue
        if any(re.search(kind, tag) and re.search(rule, text) for kind, rule in CONFLICTS):
            continue
        result.append(tag)
    return result

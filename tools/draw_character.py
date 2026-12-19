"""Costume-independent visual cues. Never copy a model's complete training prompt."""
import os
import re

# Use the actual model filename, independent of the editable display name or trigger.
# Values are positive, visible identity traits. They imply neither age nor consent.
_LOOKS = {
    "Cantarella-ill-Tanger": "purple hair, long hair, teardrop facial mark, bangs",
    "Robertlu1021_kafka_honkai_star_rail_v1.0-000010": "purple hair, purple eyes, ponytail, long hair",
    "Robertlu1021_the_herta_honkai_star_rail_v2.0-000010": "brown hair, purple eyes, long hair",
    "ShouAnRen_ill": "blue hair, blue eyes, long hair, bangs",
    "c2_constance_(honkai_star_rail)_ilv1.0-xl": "black hair, purple eyes, long hair, mole under eye, horns",
    "c_phrolova_(wuthering_waves)_ilv1.0_xl": "long hair, braid, bandage over one eye",
    "elysia_illustrious_12in1": "pink hair, blue eyes, long hair, pointy ears",
    "genshin-shenhe-officialart-illustriousxl-lora-nochekaiser": "white hair, blue eyes, very long hair, braided ponytail, hair over one eye",
    "raiden-shogun-officialart-illustriousxl-lora-nochekaiser": "purple hair, purple eyes, long hair, single braid, blunt bangs, mole under eye, hair flower",
    "yae-miko-officialart-illustriousxl-lora-nochekaiser": "pink hair, purple eyes, low-tied long hair, drooping fox ears, hair between eyes, gold hair ornament",
    "zani-ill-Tanger": "grey hair, red eyes, horns, hair between eyes, demon tail",
    "zhuangfangyi_v1_ill-000008": "long hair, black hair, pointy ears, dragon tail",
    "ZZZ_BurniceWhite_IL": "blonde hair, twintails",
    "ZZZ_CaesarKing_IL": "short hair, grey hair, x hair ornament, hair between eyes",
    "ZZZ_AstraYao_ILv2.0": "black hair, red eyes, long hair, blunt bangs, hair intakes",
    "ZZZ_Dialyn_IL": "half white hair, half black hair, ahoge, bangs",
    "ZZZ_EvelynChevalier_ILv2.0": "blonde hair, purple eyes, mole under eye, braided bun, asymmetrical bangs",
    "ZZZ_GraceHoward_ILv1.0": "black hair, orange eyes, low ponytail, ahoge",
    "ZZZ_HoshimiMiyabi_ILv2.0": "black hair, red eyes, long hair, blunt bangs, white pupils, animal ears",
    "ZZZ_JaneDoe_IL": "black hair, short hair, mouse ears, mouse tail",
    "ZZZ_NicoleDemara_ILv1.0": "pink hair, green eyes, long hair, asymmetrical bangs, hairclip",
    "ZZZ_RinaAlexandrina_ILv1.0": "grey hair, red eyes, long hair, bangs",
    "ZZZ_Trigger_ILv1.0": "blonde hair, long hair, ponytail, parted bangs, black blindfold",
    "ZZZ_Vivian_ILv1.0": "purple hair, red eyes, white streaked hair, mole under eye, pointy ears",
    "ZZZ_YanagiTsukishiro_ILv1.0": "pink hair, pink eyes, long hair, braided ponytail, glasses",
    "ZZZ_Yixuan_IL": "white hair, long hair, yellow eyes, bangs",
    "ZZZ_ZhuYuan_ILv1.0": "black hair, red eyes, ponytail, orange streaked hair",
    "sikknew-ill-Tanger": "grey hair, red eyes, long hair, skirk hair ornament",
    "Eldreda_unbringer_il_12138": "grey hair, heterochromia, blue eyes, yellow eyes, long hair, horns",
}
LOOKS = {key.casefold() + ".safetensors": value.split(", ") for key, value in _LOOKS.items()}

# Keep terms for the original garments apart from permanent traits and accessories.
# Never ingest a model's raw training captions as a negative prompt.
_COSTUMES = {
    "ZZZ_YanagiTsukishiro_ILv1.0": "dress shirt, black skirt, neck ribbon, shoulder armor, wrist belt, gloves, stockings, high heels",
    "Cantarella-ill-Tanger": "white dress, single thighhigh, detached sleeves, white footwear, maid headdress",
    "ZZZ_ZhuYuan_ILv1.0": "police uniform, cropped jacket, black vest, white shirt, necktie, black gloves, tight pants, boots",
    "ZZZ_GraceHoward_ILv1.0": "black crop top, detached sleeves, fingerless gloves, black pants, belt, boots",
    "ZZZ_RinaAlexandrina_ILv1.0": "maid outfit, long sleeves, gloves, dress, apron, stockings, high heels",
    "zani-ill-Tanger": "black jacket, white shirt, red necktie, black gloves, belt, pants, high heels",
}
COSTUMES = {key.casefold() + ".safetensors": value.split(", ") for key, value in _COSTUMES.items()}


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
    if (re.search(r"未满\s*(?:18|十八)|\bunder[- ]?18\b|(?<![a-z0-9])(?:[0-9]|1[0-7])(?:\s*岁|[- ]*years?(?:[- ]old)?\b|\s*y/?o\b)|(?<![一二三四五六七八九十])(?:十[一二三四五六七]?|[一二三四五六七八九])岁", text)
            or not re.search(r"\badult (?:woman|female)\b|(?<!未)成年女性", text)
            or not re.search(r"\b(?:anime|cel shading|manga|2d illustration)\b|二次元|平涂|动漫", text)
            or not re.search(r"(?:^|[,，]\s*)(?:(?:completely|fully) )?(?:nude|naked|全裸|裸体)(?:[,，]|$)", text)
            or re.search(r"\b(?:teen\w*|kids?|child\w*|schoolgirls?|minors?|chibi|loli|underage|photoreal\w*|photo\w*|realistic|live action)\b|未成年|幼态|少女|儿童|真人|(?<!非)写实", text)):
        raise SystemExit("原服装抑制仅用于已核实成年、明确要求全裸的单人二次元文生图。请核实原设定。")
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
    for tag in character_traits(card):
        if normalized(tag) in text or normalized(tag) in excluded:
            continue
        if re.search(r"\b(?:without|no|remove) (?:any )?(?:accessories|jewelry|ornaments)\b|不要饰品", text) and re.search(r"ornament|flower|clip|glasses", tag):
            continue
        if any(re.search(kind, tag) and re.search(rule, excluded) for kind, rule in EXCLUSIONS):
            continue
        if any(re.search(kind, tag) and re.search(rule, text) for kind, rule in CONFLICTS):
            continue
        result.append(tag)
    return result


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

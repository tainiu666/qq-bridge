# -*- coding: utf-8 -*-
"""大肥鱼自建工作流引擎 —— 直接打本地 ComfyUI，现场拼节点图，零预设。

不用任何存好的 workflow JSON：底座、LoRA、ControlNet、采样器、img2img、
二次采样全部是命令行积木，缺哪个补哪个。

子命令
  catalog   列当前 ComfyUI 能吃的东西（模型/采样器/调度器）
  nodes     查节点签名（自己发现新积木）
  draw      积木出图（主入口）
  graph     提交任意 api-format 节点图（真·自建）
  check     技术自检（转发 fish_check.py）

出图末行固定契约，供上层（MCP）解析：
  PATH=<绝对路径> SEED=<int> SIZE=WxH CHECK=<分数|-> TRIES=<n>
"""
import argparse
import base64
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import contextlib
import urllib.error
import urllib.request
from draw_character import (COSTUMES, all_cards as card_info_all, card_info, card_raw,
                            character_traits, missing_traits, model_key, normalized,
                            outfit_negative, variant_triggers)

from draw_policy import retry_fits, wait_for_images, STYLES as CHECK_STYLES, RetryPrompt, anime_intent, draw_seeds, history_timing, resolve_style
from draw_spatial import condition_regions, handoff_guide, parse_spatial, styled_text
from draw_jobs import append_job, new_job_id, now_ms as jobs_now_ms, reconcile_pending, update_job
from gpu_lease import claim_draw_lease, read_lease, release_draw_lease, renew_lease, resolve_lease_file
from comfy_payload import check_style_tag, parse_hires as _parse_hires, prompt_payload

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.join(ROOT, "tools")
OUTDIR = os.path.join(ROOT, "refs", "out")
COMFY = (os.environ.get("COMFY_URL") or "http://127.0.0.1:8188").rstrip("/")
PY = os.environ.get("DSH_PYTHON") or sys.executable

# ----------------------------------------------------------------------------
# 默认档位：只是兜底，任何一项都能被命令行覆盖。不做天花板。
# ----------------------------------------------------------------------------
PROFILES = {
    "illustrious": {"steps": 28, "cfg": 5.5, "sampler": "dpmpp_2m", "scheduler": "karras",
                    "size": (896, 1216)},
    "qwen21": {"steps": 26, "cfg": 2.5, "sampler": "euler", "scheduler": "simple",
               # 2026-12-05：定稿要求 26 步（20 步画不住复杂解剖，和 AGENTS/DRAW-QWEN21 对齐）。
               # 2026-12-03 主人问出来才改尺寸：原来兜底是 1024x1024 方图，人像被压扁、脸占比过大。
               # 定稿竖版 1024x1536，显式 --size 仍然优先。
               "size": (1024, 1536)},
}
FRAMING = {
    "portrait": (896, 1216),   # 半身 / 人像（与 hq2 默认一致）
    "full_body": (832, 1216),
    "square": (1024, 1024),
    "landscape": (1216, 832),  # 并排人物 / 横向环境
    "wide": (1344, 768),
}

NEG_COMMON = ("text, letters, watermark, signature, logo, artist name, copyright name, "
              "poster border, frame, picture frame, comic panel, panel borders, speech bubble, "
              "multiple views, character sheet, front view and back view together, "
              "extra limbs, extra arms, extra legs, extra fingers, fused fingers, bad hands, "
              "bad anatomy, blurry, jpeg artifacts, lowres, "
              "censored, mosaic censor, bar censor, pixelated")

NEG_ILI = NEG_COMMON + (", flat color, cel shading, flat lighting, sticker, plain shading, "
                        "2d cutout, washed out, grey haze")


def illustration_negative(prompt, defaults=NEG_ILI, spatial=None):
    """Resolve only built-in style conflicts. Keep custom negatives separate."""
    shared = (spatial or {}).get("shared_style", "")
    text = re.sub(r"[-_]+", " ", (prompt + ", " + shared).casefold())
    tags = [re.sub(r":\s*[\d.]+$", "", part.strip(" ()[]（）"))
            for part in re.split(r"[,，、;；。\n]", text)]
    cel = any(re.fullmatch(r"(?:(?:clean|crisp|sharp|soft|anime|classic|simple|2d) )*cel shad(?:ing|ed)(?: anime| illustration| style)?|(?:日系|日式)?赛璐[璐珞](?:风格?|上色)?", tag)
              for tag in tags)
    flat = any(re.fullmatch(r"flat colou?rs?|flat shading|(?:纯色|日系)?平涂(?:风格?|上色)?", tag)
               for tag in tags)
    if not cel and not flat:
        return defaults
    # Tonal separation can still coexist with deliberate cel shading.
    omit = {"cel shading", "flat color", "plain shading"}
    return ", ".join(tag for tag in defaults.split(", ") if tag not in omit)


NEG_QWEN = ("low quality, worst quality, blurry, jpeg artifacts, watermark, text, logo, "
            "signature, extra fingers, deformed hands, distorted face, oversaturated, "
            "censored, mosaic censor, bar censor, pixelated")

# 写实档专属负面词：qwen21 内置那几句压不住塑料脸、动漫脸和过度磨皮。
NEG_REAL = ("anime, cartoon, illustration, 3d render, cgi, doll-like, plastic skin, airbrushed, "
            "waxy skin, over-smooth skin, beauty filter, poreless, oversaturated skin, "
            "harsh flash, flat lighting, deformed face, asymmetrical eyes")

# 2026-12-05：同一批负面词拆出「只压塑料感」的那半。
# 千问也能画二次元；用户明确要二次元/插画/赛璐璐时把 anime/illustration/cartoon 写进
# 负面词，就是自己跟自己打架（要求二次元、又把二次元压掉）。所以 auto 档按创作意图保守匹配：
# 认出二次元意图就只补质感压制那一半，明确 --neg-preset real 才整条上。
NEG_REAL_SOFT = ("3d render, cgi, doll-like, plastic skin, airbrushed, waxy skin, over-smooth skin, "
                 "beauty filter, poreless, oversaturated skin, harsh flash, flat lighting, "
                 "deformed face, asymmetrical eyes")
# 抗"丑"负面基线（2026-12-04 爸爸反馈「画的人物丑得要命」后加）：
# 千问对「成熟 / 身材丰满 / 丰满的大乳房 / 乳头挺立」这类正向词反应很直，会把人物直接
# 推成 40+ 微胖、双下巴、胸下垂。NEG_REAL 只压塑料感和动漫脸，压不住年龄和体型，这里补上。
NEG_UGLY = ("middle-aged, mature face, aged face, old woman, chubby, fat, overweight, "
            "plump body, saggy breasts, drooping breasts, pendulous breasts, double chin, "
            "heavy jowls, wrinkles, nasolabial folds, sunken cheeks, rough skin")
# 正向里出现这些词就会把年龄/体型带偏；命中只警告、不改她的词。
RISKY_POS = ("成熟", "身材丰满", "丰满的大乳房", "巨乳", "乳头挺立", "肉感", "熟女", "mature woman")

# 人像默认带妆（2026-12-06 主人要求「画写实风美女不要用素颜」）。
# 以前这件事全靠提示词里碰巧写了，工具层完全没兜；现在在正向拼装处统一补。
MAKEUP_ZH = ("精致妆容：大地色眼影、上挑细眼线、根根分明的睫毛、眉毛填色、颧骨淡腮红、"
             "哑光唇色，妆面干净不油腻")
MAKEUP_EN = ("delicate makeup, eyeshadow, winged eyeliner, defined lashes, filled eyebrows, "
             "soft blush, matte lips")
MAKEUP_MARKS = ("眼影", "眼线", "睫毛", "腮红", "口红", "唇色", "唇釉", "妆容", "妆面", "眉",
                "makeup", "eyeshadow", "eyeliner", "mascara", "blush", "lipstick", "lip gloss",
                "foundation", "contour")
NO_MAKEUP_MARKS = ("素颜", "裸妆", "无妆", "未化妆", "不化妆", "不施粉黛", "刚睡醒", "卸妆",
                   "no makeup", "bare face", "without makeup", "natural face", "no-makeup")
# 2026-12-06 主人定：**只有千问画写实风女性**才补妆；二次元（含 Q 版）一律不补，
# 男性不补，光辉 SDXL 线不补。所以这里拆成「明确女性」「中性人像」「明确男性」三张表。
FEMALE_MARKS = ("女孩", "女性", "少女", "女人", "美女", "女生", "女子", "姑娘", "妹子",
                "小姐姐", "女士", "新娘", "女仆", "女学生", "姐姐", "人妻", "女孩儿",
                "girl", "woman", "female", "lady", "人妻")
# 中性词（人像/人物/模特/写真）不足以判定性别，所以不参与补妆判定。
NON_HUMAN_MARKS = ("风景", "建筑", "室内设计", "动物", "静物", "产品图", "landscape",
                   "architecture", "product shot", "still life")


def apply_makeup(prompt, enabled=True, base=None):
    """人像默认带妆；明确写素颜/裸妆就跳过；非人像不加。

    写实（千问）用中文妆句，二次元/光辉用英文 tag —— CLIP 对中文理解差，别混着来。
    返回 (prompt, note)，note 只用于回执/日志。
    """
    text = prompt or ""
    low = text.casefold()
    if not enabled:
        return text, None
    # 只对千问写实线：二次元（光辉 / 动漫风提示词 / Q 版）一律不补妆（2026-12-06 主人定）。
    if base is not None and base != "qwen21":
        return text, None
    if base == "qwen21" and anime_intent(text):
        return text, None
    if any(m.casefold() in low for m in NO_MAKEUP_MARKS):
        return text, "提示词写了素颜/裸妆，不补妆容"
    if any(m.casefold() in low for m in MAKEUP_MARKS):
        return text, None
    if any(m.casefold() in low for m in NON_HUMAN_MARKS):
        return text, None
    # 必须明确写出女性才补：中性词（人像/人物/模特/写真）不够，免得给男性上妆。
    if not any(m.casefold() in low for m in FEMALE_MARKS):
        return text, None
    # 妆句语言跟提示词走（写实中文句、二次元/英文 tag 用英文），别把中文塞进英文 tag 里。
    has_cjk = re.search(r"[\u4e00-\u9fff]", text) is not None
    clause = MAKEUP_ZH if has_cjk else MAKEUP_EN
    sep = "" if text.rstrip().endswith(("，", ",", "。", ".")) else ("。" if has_cjk else ". ")
    return text.rstrip() + sep + clause, "人像默认补了妆容（要素颜就在提示词里写「素颜」或加 --no-makeup）"

# 她自己最容易翻车的缺陷：鲸鳍耳和人类耳一起长出来（两对耳朵）。
# 只在挂她的角色 LoRA 时自动追加，或显式 --no-extra-ears，避免误伤兽耳/精灵耳角色。
NEG_EXTRA_EARS = ("extra ears, duplicate ears, four ears, two pairs of ears, "
                  "human ears plus animal ears, cat ears, elf ears")

def strip_genital_neg(text):
    """把压制色情的私处/乳头负词从 negative 里剥掉（2026-12-01 爸爸要求：模型要愿意色色）。"""
    import re as _re
    if not text:
        return text
    pat = _re.compile(
        r"\b(?:exaggerated labia|oversized labia|labia majora|labia minora|labias?|"
        r"pussy|crotch closeup|crotch|genitals?|vagina(?:l)?|clitoris|vulva(?:r)?|"
        r"anus|anal|areolas?|nipples?|penetration|gaping hole|covered pussy|no nudity)\b", _re.I)
    t = pat.sub("", text)
    t = _re.sub(r"\s{2,}", " ", t)
    t = _re.sub(r"(?:\s*,\s*){2,}", ", ", t)
    t = _re.sub(r"^\s*,\s*", "", t)
    t = _re.sub(r"\s*,\s*$", "", t)
    return t.strip(" ,")


_R18_HINT = re.compile(
    r"(?<![a-z0-9])(?:nude|naked|topless|pussy|vagina|labia|clitoris|vulva|nipples?|areolas?|"
    r"spread[-_ ]legs|bare[-_ ]breasts?|penetration|explicit|nsfw|r[-_\s]?18g?)(?![a-z0-9])"
    r"|成人(?:向|插画)|涩图|色图|裸体|全裸|赤裸|裸身|露骨|阴部|阴唇|私处|下体|乳晕|张开双腿|m字腿",
    re.I)


def r18_prompt_boost(prompt, base):
    """本地成人向内容直接补上去审查与细节质量词，不改用户主体描述。"""
    if not prompt or not _R18_HINT.search(prompt):
        return prompt
    low = prompt.casefold()
    if base == "qwen21":
        if not re.search(r"无修正|无马赛克|uncensored|no censor", low):
            return prompt.rstrip("，,。. ") + "，无修正、无马赛克，解剖与皮肤细节清晰真实"
        return prompt
    if not re.search(r"\buncensored\b|无修正", low):
        return prompt.rstrip(", ") + ", uncensored, detailed anatomy, detailed skin"
    return prompt



MAX_SIDE = 4096          # 本地成图可用到 4096；QQ 发送端另有自己的体积/尺寸处理
UPLOAD_TTL = 8 * 3600    # 上传缓存有效期（秒）
EDIT_MODES = ("outfit", "pose", "restyle")

LORA_TUNING = {
    "deepseekchan_illust.safetensors": {
        "aliases": ["大肥鱼", "大肥鱼女仆装", "DeepSeek Chan"],
        "trigger": "deepseekchan",
        "outfit_trigger": r"deepseekchan_\(maid_dress\)",
        "recommended_weight": 0.8,
        "usage": "画本人时用身份触发词。要女仆装可追加服装触发词，换装时省略。",
    },
    "genshin-hutao-officialart-illustriousxl-lora-nochekaiser.safetensors": {
        "aliases": ["胡桃", "Hu Tao"],
        "trigger": "genshin hutao",
        "recommended_weight": 0.8,
        "usage": "画胡桃时先用这一层，再写衣服、动作和场景。",
    },
    "detailed hand focus style illustriousxl v1.1.safetensors": {
        "aliases": ["手部细节", "手指修复"],
        "recommended_weight": 0.35,
        "usage": "手在画面前景时按需挂。先看手型和画风，再决定是否加权或使用局部重绘。",
    },
    "lenovo_ultrareal_qwen21.safetensors": {
        "aliases": ["Qwen 超写实(UltraReal)", "Lenovo UltraReal", "ultrareal"],
        "recommended_weight": 1.0,
        "usage": "千问写实人像首选基底（Civitai 23万下载）。1.0 满权同 seed 技术分 100，皮肤和发丝比裸跑更细，脸型不漂。和其他 LoRA 不叠。",
    },
    "korean_beauty_qwen21.safetensors": {
        "aliases": ["韩式妆造", "Korean Beauty"],
        "recommended_weight": 0.55,
        "usage": "韩妆专用：水光肌、平直眉、卧蚕、渐变咬唇一次到位。0.55 自然，0.8 起皮肤发塑料、脸过度精致。只挂它一条。",
    },
}


LORA_TUNING.update({
    # 挽昼两位（2026-12-06 加）：文件自带的训练词就是角色触发词，38/38 条全命中。
    # 大挽昼的文件名被作者拼成 `unbringer`（应为 sunbringer），表键必须照抄文件名，别去改它。
    "Eldreda_unbringer_il_12138.safetensors": {
        "aliases": ["大挽昼（绝区零）", "大挽昼", "艾尔妲·挽昼", "Eldreda Sunbringer"],
        "trigger": "eldreda sunbringer",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "Dracaene Sunbringer v0.9 illustrious-000058.safetensors": {
        "aliases": ["小挽昼（绝区零）", "小挽昼", "德蕾琪娜·挽昼", "Dracaene Sunbringer"],
        "trigger": "dracaene sunbringer",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_astrayao_ilv2.0.safetensors": {
        "aliases": ["耀嘉音（绝区零）", "耀嘉音", "Astra Yao"],
        "trigger": "4str4",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_corinwickes_ilv1.0.safetensors": {
        "aliases": ["可琳（绝区零）", "可琳", "Corin"],
        "trigger": "crnwks",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_evelynchevalier_ilv2.0.safetensors": {
        "aliases": ["伊芙琳（绝区零）", "伊芙琳", "Evelyn"],
        "trigger": "ch3v4l13r",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_gracehoward_ilv1.0.safetensors": {
        "aliases": ["格丽丝（绝区零）", "格丽丝", "Grace"],
        "trigger": "zzzgrace",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_janedoe_il.safetensors": {
        "aliases": ["简杜（绝区零）", "简杜", "Jane Doe"],
        "trigger": "jane doe",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_jufufu_il.safetensors": {
        "aliases": ["橘福福（绝区零）", "橘福福", "Ju Fufu"],
        "trigger": "ju fufu",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_koledabelobog_ilv1.0.safetensors": {
        "aliases": ["珂蕾妲（绝区零）", "珂蕾妲", "Koleda"],
        "trigger": "bel0b0g",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_nicoledemara_ilv1.0.safetensors": {
        "aliases": ["妮可（绝区零）", "妮可", "Nicole"],
        "trigger": "n1c0le",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_qingyi_ilv1.0.safetensors": {
        "aliases": ["青衣（绝区零）", "青衣", "Qingyi"],
        "trigger": "q1ngyi",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_trigger_ilv1.0.safetensors": {
        "aliases": ["扳机（绝区零）", "扳机", "Trigger"],
        "trigger": "tr1gg3r",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_yanagitsukishiro_ilv1.0.safetensors": {
        "aliases": ["月城柳（绝区零）", "月城柳", "Yanagi"],
        "trigger": "yngtskchr",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_yuzuhaukinami_ilv1.0.safetensors": {
        "aliases": ["浮波柚叶（绝区零）", "浮波柚叶", "Yuzuha"],
        "trigger": "yuzuh4",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
    "zzz_zhuyuan_ilv1.0.safetensors": {
        "aliases": ["朱鸢（绝区零）", "朱鸢", "Zhu Yuan"],
        "trigger": "zhu yuan",
        "recommended_weight": 0.8,
        "usage": "绝区零角色，触发词写进正向最前面；换装时保留触发词。",
    },
})



# ── 画质增强类（2026-12-03 实测，同 seed 20261203 同提示词，指标为高频细节/锐度）──
LORA_TUNING.update({
    "add_detail_slider_illustrious_v1.2.safetensors": {
        "aliases": ["加细节滑块", "Add Detail Slider", "add_detail"],
        "recommended_weight": 0.9,
        "cel_weight": 0.55,
        "usage": "平涂人像要保留背景层次可先试 0.55。0.9 在部分画面会简化褶皱、改变眼形，固定种子复核。无触发词。",
    },
    "detail_tweaker_illustrious_v3.safetensors": {
        "aliases": ["细节调节器", "Detail Tweaker"],
        "trigger": "",
        "recommended_weight": 0.4,
        "usage": "会把画风推向半写实（皮肤高光、嘴唇质感、线条变软），锐度反而下降；要写实化才挂，权重别超过 0.5。无触发词。",
    },
    "aqm_masterpiece_illustrious_v1.safetensors": {
        "aliases": ["杰作美学", "AQM 杰作", "Aesthetic Quality Modifiers Masterpiece"],
        "trigger": "",
        "recommended_weight": 0.6,
        "usage": "masterpiece / very aesthetic 概念 LoRA，实测只加腮红和皮肤光泽，细节几乎不变；默认不挂。",
    },
    "aqm_best_quality_illustrious_v1.safetensors": {
        "aliases": ["最佳质量美学", "AQM 最佳", "Aesthetic Quality Modifiers Best Quality"],
        "trigger": "",
        "recommended_weight": 0.7,
        "usage": "best quality 概念 LoRA，指标与基线持平（锐度 -0.6%），默认不挂。",
    },
    "eye_focus_illustrious.safetensors": {
        "aliases": ["眼睛聚焦", "Eye Focus"],
        "recommended_weight": 0.5,
        "usage": "眼睛细节 LoRA，本机实测细节指标与基线持平；要特写眼睛再试，别当画质插件用。",
    },
    "dark_eye_detail_illustrious.safetensors": {
        "aliases": ["暗瞳眼细节", "Dark Eye Detail"],
        "recommended_weight": 0.5,
        "usage": "偏暗环境下的眼睛细节，特写或暗调构图再用。",
    },
    # ---- 2026-12-04 触发词按文件自带训练词表核对（旧表里有 24 个重复键，后写的静默覆盖前面的，已去重）
    # 空字符串 = 明确声明没有角色触发词，lora_tuning() 会直接返回，不再回落到 1girl/3d/jacket 这类通用标签
    "zzz_caesarking_il.safetensors": {
        "aliases": ["凯撒·金（绝区零）", "凯撒·金"],
        "trigger": "caesar king",
        "recommended_weight": 0.8,
        "usage": "文件词表首词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_piperwheel_il.safetensors": {
        "aliases": ["派派·韦尔（绝区零）", "派派·韦尔"],
        "trigger": "piper wheel",
        "recommended_weight": 0.8,
        "usage": "文件词表首词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_dialyn_il.safetensors": {
        "aliases": ["琉音（绝区零）", "琉音"],
        "trigger": "dialyn",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_sunna_ilv1.0.safetensors": {
        "aliases": ["千夏（绝区零）", "千夏"],
        "trigger": "sunna",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_vivian_ilv1.0.safetensors": {
        "aliases": ["班希（绝区零）", "班希"],
        "trigger": "v1v1an",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_yixuan_il.safetensors": {
        "aliases": ["仪玄（绝区零）", "仪玄"],
        "trigger": "y1yu4n",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_soukaku_il.safetensors": {
        "aliases": ["苍角（绝区零）", "苍角"],
        "trigger": "soukaku",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词，旧值 EBSoukaku 词表里没有。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_anbydemara_ilv2.0.safetensors": {
        "aliases": ["安比·德玛拉（绝区零）", "安比·德玛拉"],
        "trigger": "anby demara",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_rinaalexandrina_ilv1.0.safetensors": {
        "aliases": ["丽娜·亚历山德里娜（绝区零）", "丽娜·亚历山德里娜"],
        "trigger": "alexandrina sebastiane",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_burnicewhite_il.safetensors": {
        "aliases": ["柏妮思·怀特（绝区零）", "柏妮思·怀特"],
        "trigger": "burnice white",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词，旧值 burnicezzz 词表里没有。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_lucy_il.safetensors": {
        "aliases": ["露西·德·蒙特菲奥（绝区零）", "露西·德·蒙特菲奥"],
        "trigger": "",
        "recommended_weight": 0.8,
        "usage": "文件词表和作者推荐词都没有独立角色词，按原设定写外观。",
    },
    "zzz_hoshimimiyabi_ilv2.0.safetensors": {
        "aliases": ["星见雅（绝区零）", "星见雅"],
        "trigger": "hsmyb",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "shouanren_ill.safetensors": {
        "aliases": ["守岸人（鸣潮）", "守岸人"],
        "trigger": "shouanren",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "norma v0.9 illustrious-000022.safetensors": {
        "aliases": ["诺姆（绝区零）", "诺姆"],
        "trigger": "norma (zenless zone zero)",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "sikknew-ill-tanger.safetensors": {
        "aliases": ["丝柯克（原神）", "丝柯克"],
        "trigger": "skirk (genshin impact)",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "cartethyia&fleurdelys-ill-tanger.safetensors": {
        "aliases": ["卡提希娅与芙露德莉丝（鸣潮）", "卡提希娅与芙露德莉丝"],
        "trigger": "cartethyia",
        "recommended_weight": 0.8,
        "usage": "双人 LoRA，取本体的角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "elysia_illustrious_12in1.safetensors": {
        "aliases": ["爱莉希雅（崩坏3·12套）", "爱莉希雅"],
        "trigger": "elys",
        "recommended_weight": 0.8,
        "usage": "文件词表角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    "zzz_ellenjoe_il.safetensors": {
        "aliases": ["艾莲·乔（绝区零）", "艾莲·乔"],
        "trigger": "",
        "recommended_weight": 0.8,
        "usage": "文件词表里没有任何角色词，只有 3d/solo 这类通用标签。换装/换姿势保留触发词，服饰词可删。",
    },
    "Robertlu1021_kafka_honkai_star_rail_v1.0-000010.safetensors": {
        "aliases": ["卡芙卡（星穹铁道）", "卡芙卡"],
        "trigger": r"kafka_\(honkai_star_rail\)",
        "recommended_weight": 0.8,
        "usage": "作者提供的多套外观共用这个角色词，外套和眼镜按要求选。文件高频词没有收录角色名。",
    },
    "claude_illi_v5.safetensors": {
        "aliases": ["Claude 娘（原创）", "Claude 娘"],
        "trigger": "",
        "recommended_weight": 0.8,
        "usage": "文件词表只有 masterpiece/best quality 这类画质词。换装/换姿势保留触发词，服饰词可删。",
    },
    "Front Innocent_v2_illustriousXL.safetensors": {
        "aliases": ["菲伊与索菲亚（Front Innocent）", "菲伊与索菲亚"],
        "trigger": "",
        "recommended_weight": 0.8,
        "usage": "文件词表只有 anime style 这类通用词。换装/换姿势保留触发词，服饰词可删。",
    },
    "ZMD-IDOR.safetensors": {
        "aliases": ["梨诺（终末地）", "梨诺"],
        "trigger": "",
        "recommended_weight": 0.8,
        "usage": "文件词表全是服装描述，没有角色词。换装/换姿势保留触发词，服饰词可删。",
    },
    # 2026-12-04 补：这两条原先取到的是外观词（pink eyes / red beret），正确值都在各自词表第一个
    "c1_firefly (spring missive) (honkai star rail)_ilv1.0_xl.safetensors": {
        "aliases": ["流萤（星穹铁道·春信）", "流萤"],
        "trigger": "firefly (spring missive) (honkai star rail)",
        "recommended_weight": 0.8,
        "usage": "星穹铁道流萤（春信皮肤）。触发词必须写进正向最前面，服饰词可删。",
    },
    "fenjin-ill-Tanger-000014.safetensors": {
        "aliases": ["风堇（星穹铁道）", "风堇", "Hyacine"],
        "trigger": "hyacine (honkai: star rail)",
        "recommended_weight": 0.8,
        "usage": "星穹铁道风堇（Hyacine）。触发词必须写进正向最前面，服饰词可删。",
    },
})
# Exact identity phrases from the local model tags and author-provided trainedWords.
# The generic fallback skips multi-word names. Do not append the remaining outfit tags.
for _file, _alias, _trigger in (
    ("Robertlu1021_the_herta_honkai_star_rail_v2.0-000010", "大黑塔", r"the_herta_\(honkai_star_rail\)"),
    ("Cantarella-ill-Tanger", "坎特蕾拉", r"cantarella \(wuthering waves\)"),
    ("c1_iuno (wuthering waves)_ilv1.0-xl", "尤诺", r"iuno \(wuthering waves\)"),
    ("c2_constance_(honkai_star_rail)_ilv1.0-xl", "康丝坦丝", r"constance \(honkai star rail\)"),
    ("c_phrolova_(wuthering_waves)_ilv1.0_xl", "弗洛洛", r"phrolova \(wuthering waves\)"),
    ("deniaV2-000005", "达妮娅", r"denia \(wuthering waves\)"),
    ("genshin-shenhe-officialart-illustriousxl-lora-nochekaiser", "申鹤", "genshin shenhe"),
    ("lupa (wuthering waves)_Illustrious", "露帕", r"lupa \(wuthering waves\)"),
    ("raiden-shogun-officialart-illustriousxl-lora-nochekaiser", "雷电将军", "raiden shogun"),
    ("yae-miko-officialart-illustriousxl-lora-nochekaiser", "八重神子", "yae miko"),
    ("zani-ill-Tanger", "赞妮", r"zani \(wuthering waves\)"),
    ("zhuangfangyi_v1_ill-000008", "庄方宜", r"zhuang fangyi \(arknights\)"),
    ("Phoebe(Wuthering Waves)-1", "菲比", r"phoebe\(wuthering waves\)"),
):
    LORA_TUNING[_file + ".safetensors"] = {"trigger": _trigger, "aliases": [_alias], "recommended_weight": 0.8}

TRIGGER_SKIP = {
    "1girl", "1boy", "2girls", "solo", "breasts", "smile", "3d", "looking at viewer",
    "baseout", "moonout", "white background", "simple background", "long hair", "short hair",
    "jewelry", "horns", "earrings", "bangs", "twintails", "necklace", "ponytail", "braid",
    "masterpiece", "best quality", "detailed", "very aesthetic", "absurdres",
}


_TRIG_OVERRIDE = {"mtime": None, "data": {}}


def lora_trigger_override(name):
    """控制台手填的触发词（state/lora-trigger-overrides.json），优先级最高。"""
    p = os.path.join(ROOT, "state", "lora-trigger-overrides.json")
    try:
        mt = os.path.getmtime(p)
    except OSError:
        return ""
    if _TRIG_OVERRIDE["mtime"] != mt:
        try:
            with open(p, encoding="utf-8") as f:
                data = json.load(f)
            _TRIG_OVERRIDE["data"] = {str(k).lower(): v for k, v in (data or {}).items()}
        except Exception:
            _TRIG_OVERRIDE["data"] = {}
        _TRIG_OVERRIDE["mtime"] = mt
    return str(_TRIG_OVERRIDE["data"].get(os.path.basename(name).lower()) or "")


# 调校表的键必须大小写无关地查（2026-12-06 修）。
# 原来是 `LORA_TUNING.get(basename.casefold())`：表里只要有大小写字母的键就永远查不到，
# 而且是**静默**回落到训练词——大挽昼就是这样把 `eldreda sunbringer` 丢成了 `heterochromia`。
# 现在建一份 casefold 索引；撞键时优先「本来就是小写」的那个，并把冲突记下来供审计。
_TUNING_CF = None
TUNING_KEY_COLLISIONS = []


def _tuning_index():
    global _TUNING_CF
    if _TUNING_CF is None:
        idx = {}
        for k, v in LORA_TUNING.items():
            cf = k.casefold()
            if cf in idx and idx[cf] is not v:
                if k == cf:
                    idx[cf] = [k, v]  # 小写键优先，占位记录下来
                    continue
                if isinstance(idx[cf], list):
                    if idx[cf][0] != cf:
                        TUNING_KEY_COLLISIONS.append((k, idx[cf][0]))
                    continue
                TUNING_KEY_COLLISIONS.append((k, cf))
                continue
            idx[cf] = v
        _TUNING_CF = {k: (v[1] if isinstance(v, list) else v) for k, v in idx.items()}
    return _TUNING_CF


_LORA_CN_CACHE = {"mtime": None, "data": {}}


def _lora_cn_map():
    """state/lora-cn.json（中文显示名），按 mtime 缓存；只当只读名称表用。"""
    p = os.path.join(ROOT, "state", "lora-cn.json")
    try:
        mt = os.path.getmtime(p)
    except OSError:
        return {}
    if _LORA_CN_CACHE["mtime"] != mt:
        raw = _load_json_cache(p)
        _LORA_CN_CACHE["data"] = {os.path.basename(str(k)).casefold(): str(v)
                                  for k, v in (raw.items() if isinstance(raw, dict) else []) if v}
        _LORA_CN_CACHE["mtime"] = mt
    return _LORA_CN_CACHE["data"]


def _norm_name(value):
    return re.sub(r"[\s·・•_\-()（）\[\]【】]+", "", str(value or "").casefold())


def lora_cn(name):
    return _lora_cn_map().get(os.path.basename(str(name or "")).casefold(), "")


def lora_cn_names(name):
    """中文全名与可搜索短名：角色·纳西妲（原神） -> [全名, 纳西妲, 纳西妲（原神）]。"""
    label = lora_cn(name)
    if not label:
        return []
    out = [label]
    body = label.split("·", 1)[1] if "·" in label else label
    body = body.strip()
    if body and body not in out:
        out.append(body)
    short = re.sub(r"（[^（）]*）\s*$", "", body).strip()
    if short and short not in out:
        out.append(short)
    return out


def lora_card_meta(name):
    try:
        return card_info(name)
    except Exception:
        return {"identity": [], "outfit": [], "notes": "", "aliases": [], "triggers": [],
                "variants": [], "issues": []}


def _card_tuning_fields(name, tuning):
    """把角色卡里的可选字段补进调校条目（调校表显式值优先）。"""
    meta = lora_card_meta(name)
    out = dict(tuning)
    aliases = list(out.get("aliases") or ())
    for alias in meta.get("aliases") or ():
        if alias not in aliases:
            aliases.append(alias)
    for alias in lora_cn_names(name):
        if alias not in aliases:
            aliases.append(alias)
    if aliases:
        out["aliases"] = aliases
    if "trigger" not in out:
        triggers = meta.get("triggers") or []
        if triggers:
            out["trigger"] = triggers[0]
        elif meta.get("hasTriggers"):
            out["trigger"] = ""
    if "recommended_weight" not in out and meta.get("recommended_weight") is not None:
        out["recommended_weight"] = meta["recommended_weight"]
    if "outfit_trigger" not in out and meta.get("outfit_trigger"):
        out["outfit_trigger"] = meta["outfit_trigger"]
    if "usage" not in out and meta.get("usage"):
        out["usage"] = meta["usage"]
    return out


def lora_tuning(name, metadata=None):
    tuning = _card_tuning_fields(name, _tuning_index().get(os.path.basename(name).casefold(), {}))
    ov = lora_trigger_override(name)
    if ov:
        tuning = dict(tuning)
        tuning["trigger"] = ov
        return tuning
    if tuning.get("trigger"):
        return tuning
    # 2026-12-04：调校表里显式写了空 trigger = 「这条 LoRA 没有角色触发词」，直接返回，
    # 别再去 meta 训练词里捡 1girl / 3d / jacket 这类通用标签当触发词（3d 会把画风推成 3D）。
    if "trigger" in tuning:
        return tuning
    # 2026-12-01：调校表没 trigger 时回落到 lora-meta.json 的 triggers（Civitai/文件头来源），
    # 只取第一个「像角色名」的短词，避免把 baseout / 1girl / looking at viewer 这类塞进 prompt。
    try:
        row = lora_meta(name) if metadata is None else metadata
        raw = (row.get("triggers") or "").strip()
    except Exception:
        raw = ""
    trigger = training_trigger(raw)
    return {**tuning, "trigger": trigger} if trigger else tuning


def training_trigger(raw):
    for token in str(raw or "").split(","):
        token = token.strip()
        if token and token.casefold() not in TRIGGER_SKIP and len(token) <= 40 and ":" not in token and " " not in token:
            return token
    return ""


# ----------------------------------------------------------------------------
# HTTP
# ----------------------------------------------------------------------------
def _req(path, data=None, timeout=30, headers=None):
    url = COMFY + path
    hdr = {"Accept": "application/json"}
    if headers:
        hdr.update(headers)
    r = urllib.request.Request(url, data=data, headers=hdr, method="POST" if data else "GET")
    return urllib.request.urlopen(r, timeout=timeout)


def _json(path, payload=None, timeout=30):
    body = None
    hdr = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        hdr = {"Content-Type": "application/json"}
    try:
        with _req(path, body, timeout, hdr) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")
        except Exception:
            pass
        raise RuntimeError("ComfyUI %s %s -> HTTP %s\n%s" % (
            "POST" if payload is not None else "GET", path, e.code, _friendly_error(detail)))
    except urllib.error.URLError as e:
        raise RuntimeError("连不上 ComfyUI（%s）：%s。" %
                           (COMFY, e.reason))
    if not raw:
        return {}
    return json.loads(raw.decode("utf-8", "replace"))


def _friendly_error(raw):
    """把 ComfyUI 的节点级报错翻成人话，附带是哪个节点、缺什么。"""
    try:
        d = json.loads(raw)
    except Exception:
        return raw[:800]
    bits = []
    err = d.get("error") or {}
    if isinstance(err, dict):
        bits.append(err.get("message") or err.get("type") or json.dumps(err, ensure_ascii=False)[:400])
    elif err:
        bits.append(str(err))
    for nid, ne in (d.get("node_errors") or {}).items():
        cn = ne.get("class_type") or "?"
        for e in ne.get("errors") or []:
            bits.append("节点 %s(%s): %s %s" % (nid, cn, e.get("message") or "", e.get("details") or ""))
    return "\n".join(bits)[:1500] or json.dumps(d, ensure_ascii=False)[:800]


# ----------------------------------------------------------------------------
# object_info：模型清单与节点签名
# ----------------------------------------------------------------------------
_OBJ = {"at": 0.0, "data": None}
_OBJ_CACHE_FILE = os.environ.get("QQB_OBJECT_INFO_CACHE") or os.path.join(ROOT, "state", "comfy-object-info.json")
_OBJ_CACHE_TTL = 600.0


def _obj_cache_enabled():
    if os.environ.get("QQB_OBJECT_INFO_CACHE_DISABLED") == "1":
        return False
    # Offline tests must not read/write the real state directory.
    if os.environ.get("QQ_BRIDGE_TEST_LIVE") == "0":
        return False
    # Never share disk cache with a temporary mock ComfyUI unless explicitly configured.
    if not os.environ.get("QQB_OBJECT_INFO_CACHE") and COMFY != "http://127.0.0.1:8188":
        return False
    return True


def obj_info(force=False):
    now = time.time()
    if _OBJ["data"] is not None and not force and (now - _OBJ["at"] <= 300):
        return _OBJ["data"]
    if not force and _obj_cache_enabled():
        try:
            with open(_OBJ_CACHE_FILE, encoding="utf-8") as f:
                disk = json.load(f)
            if (isinstance(disk, dict) and isinstance(disk.get("data"), dict)
                    and disk.get("comfy") == COMFY
                    and now - float(disk.get("at") or 0) <= _OBJ_CACHE_TTL):
                _OBJ["data"], _OBJ["at"] = disk["data"], float(disk.get("at") or now)
                return _OBJ["data"]
        except (OSError, ValueError, TypeError):
            pass
    data = _json("/object_info", timeout=90)
    _OBJ["data"], _OBJ["at"] = data, now
    if _obj_cache_enabled():
        try:
            os.makedirs(os.path.dirname(_OBJ_CACHE_FILE), exist_ok=True)
            tmp = _OBJ_CACHE_FILE + ".%d.tmp" % os.getpid()
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"comfy": COMFY, "at": now, "data": data}, f, ensure_ascii=False)
            os.replace(tmp, _OBJ_CACHE_FILE)
        except (OSError, TypeError, ValueError):
            pass
    return _OBJ["data"]


def _enum(node, field, fallback=()):
    """取某个 loader 的可选文件列表。

    新版 ComfyUI 对 UpscaleModelLoader 用的是 v3 的 COMBO 类型：
        ["COMBO", {"multiselect": false, "options": ["4x-UltraSharp.pth"]}]
    所以不能只看 spec[0] 是不是 list。
    """
    info = obj_info()
    try:
        spec = info[node]["input"]["required"][field]
        v = spec[0]
        if isinstance(v, list):
            return list(v)
        if isinstance(v, str) and v.upper() == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
            return list(spec[1].get("options") or [])
        return list(fallback)
    except (KeyError, IndexError, TypeError):
        return list(fallback)


def options(kind):
    kind = (kind or "").lower()
    table = {
        "ckpt": ("CheckpointLoaderSimple", "ckpt_name"),
        "checkpoint": ("CheckpointLoaderSimple", "ckpt_name"),
        "unet": ("UNETLoader", "unet_name"),
        "lora": ("LoraLoader", "lora_name"),
        "cn": ("ControlNetLoader", "control_net_name"),
        "controlnet": ("ControlNetLoader", "control_net_name"),
        "vae": ("VAELoader", "vae_name"),
        "clip": ("CLIPLoader", "clip_name"),
        "sampler": ("KSampler", "sampler_name"),
        "scheduler": ("KSampler", "scheduler"),
        "upscale": ("UpscaleModelLoader", "model_name"),
        "upscale_model": ("UpscaleModelLoader", "model_name"),
    }
    if kind not in table:
        raise SystemExit("未知清单类型 %s（可用：%s）" % (kind, ", ".join(sorted(table))))
    return _enum(*table[kind])


_FUZZY_NOTES = []
# 日志前缀：MCP 按「[lora] 名字不完全匹配」过滤后写进回执，所以不能给所有底座都盖 [lora] 的章。
# 2026-12-09 修：千问每次都靠缩写去模糊命中文本编码器，旧代码把它也标成 [lora]，
# 于是每张千问图的回执都多一条假的「LoRA 名字不完全匹配」，她还得去核对一个没挂的 LoRA。
KIND_LOG = {"lora": "lora", "clip": "clip", "unet": "unet", "vae": "vae",
            "cn": "controlnet", "upscale": "超分", "ckpt": "底模"}


def _note_fuzzy(kind, want, chosen):
    """名字对不上却悄悄换了文件，是最难查的一类错：画出来人不对还看不出原因。

    精确命中/大小写差异/中文别名命中都不提示（那些是有意为之）；只有「按子串猜中」
    这种模糊路径才记事：相似度过低直接报错让你写全名，中等相似就大声警告。
    """
    import difflib
    wb = os.path.splitext(os.path.basename(str(want or "")))[0]
    cb = os.path.splitext(os.path.basename(chosen))[0]
    if not wb or wb.casefold() == cb.casefold():
        return chosen
    ratio = difflib.SequenceMatcher(None, wb.casefold(), cb.casefold()).ratio()
    # 中文名/别名走到了前面几个分支，这里剩下的基本是「文件名写错」的场景。
    ascii_name = all(ord(c) < 128 for c in wb)
    if ascii_name and ratio < 0.45:
        raise SystemExit(
            "%s 里没有「%s」，最接近的是「%s」——差太远，不敢替你猜。\n"
            "请写全名（comfy_flow.py catalog --kind %s 可以查），或确认就是它再加全名。" % (kind, want, chosen, kind))
    note = "[%s] 名字不完全匹配：%s → %s（实际用的是后者）" % (
        KIND_LOG.get(kind, kind), want if kind != "lora" else wb, chosen)
    _FUZZY_NOTES.append(note)
    print(note, file=sys.stderr)
    return chosen

def resolve(kind, want, required=True):
    """把用户写的名字落到真实文件名上：精确 -> 去扩展名 -> 子串 -> 报候选。"""
    opts = options(kind)
    if not opts:
        if required:
            raise RuntimeError("ComfyUI 的 %s 清单是空的，模型没装好" % kind)
        return None
    if not want:
        if required:
            raise RuntimeError("必须给 %s" % kind)
        return None
    want = str(want).strip()
    if want in opts:
        return want
    low = want.lower()
    if kind in ("cn", "controlnet") and low in ("canny", "depth", "openpose"):
        # CLI values are control types, not abbreviated user filenames. Only use
        # an unambiguous SDXL model; generic fuzzy matching rejects short names.
        names = [o for o in opts if re.search(r"(?<![a-z0-9])" + low + r"(?![a-z0-9])", o.lower())
                 and re.search(r"sd[-_ ]?xl|illustrious", o, re.I)]
        if len(names) == 1:
            return names[0]
        if not names and not required:
            return None
        raise RuntimeError("需要唯一的 SDXL %s 控制模型，匹配 %d 个：%s" %
                           (low, len(names), ", ".join(names[:8]) or "无"))
    exact2 = [o for o in opts if o.lower() == low or os.path.splitext(o)[0].lower() == low]
    if len(exact2) == 1:
        return exact2[0]
    if kind == "lora":
        aliases = [o for o in opts if low in {a.casefold() for a in lora_tuning(o).get("aliases", ())}]
        if len(aliases) == 1:
            return aliases[0]
        # 中文名/别名按去标点归一后匹配，解决「简·杜」vs「简杜」、「可琳·威克斯」全名等差异。
        want_norm = _norm_name(want)
        by_norm = []
        if want_norm:
            for o in opts:
                names = list(lora_tuning(o).get("aliases", ()) or ()) + lora_cn_names(o)
                alias_label = str((lora_alias(o) or {}).get("label") or "")
                if alias_label:
                    names.append(alias_label)
                if any(_norm_name(n) == want_norm for n in names if n):
                    by_norm.append(o)
        if len(by_norm) == 1:
            return by_norm[0]
        # 别名表里的中文 label 也参与解析。这里只做名字映射：权重与触发词仍来自
        # LORA_TUNING / 文件头，别名不提供任何参数，所以「用中文名」和「写全文件名」
        # 出图结果完全一致，不会因为起中文名而改变质量。
        # 包含匹配而非全等：别名表存纯短名（赞妮），中文名表存带分类的全名
        # （角色·赞妮（鸣潮）），两种写法都得能用。命中必须唯一，模糊多义就不猜。
        by_label = [o for o in opts
                    if low and (low in str((lora_alias(o) or {}).get("label") or "").strip().casefold()
                                or any(low in n.casefold() for n in lora_cn_names(o)))]
        if len(by_label) == 1:
            return by_label[0]
    cands = [o for o in opts if low in o.lower()]
    if len(cands) == 1:
        return _note_fuzzy(kind, want, cands[0])
    # 反向：用户写得更全（带目录/扩展名）
    cands2 = [o for o in opts if os.path.splitext(o)[0].lower() in low]
    if len(cands2) == 1:
        return _note_fuzzy(kind, want, cands2[0])
    pool = cands or cands2 or opts
    if not required:
        return None
    raise RuntimeError("%s 里找不到「%s」。最接近的候选：%s" %
                       (kind, want, ", ".join(pool[:12])))


QWEN_HINT = re.compile(r"(qwen|qwen2\.?1)", re.I)
H3_LORA = re.compile(r"^minimax[\s_-]*h3[\s_-]", re.I)

# 底座判定顺序：safetensors 元数据 → tensor key 特征 → 文件名 → 别名表。
# 文件名**不可靠**：有些写实 LoRA 名字里不带 qwen，真实底座却是 qwen_image_2；
# 名字里没有 qwen，真实底座却是 qwen_image_2；以前按文件名判成 sdxl，
# 挂到 Illustrious 上必糊。
_META_CACHE = {"data": None}
LORA_META_FILE = os.path.join(ROOT, "state", "lora-meta.json")
LORA_ALIAS_FILE = os.path.join(ROOT, "state", "lora-aliases.json")
_ALIAS_CACHE = {"data": None}


def lora_dir():
    """LoRA 目录：config.json 顶层 loraDir（也兼容 imageGen.loraDir），再兜底常见安装路径。"""
    try:
        with open(os.path.join(ROOT, "config.json"), encoding="utf-8") as f:
            cfg = json.load(f)
        cands = [cfg.get("loraDir") or "", (cfg.get("imageGen") or {}).get("loraDir") or ""]
        for d in cands:
            if d and os.path.isdir(d):
                return d
    except Exception:
        pass
    for d in ("F:/Comfy-Desktop/ComfyUI-Shared/models/loras",
              "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/models/loras"):
        if os.path.isdir(d):
            return d
    return ""


def _read_safetensors_head(path):
    """只读文件头（8 字节长度 + JSON header），不加载权重。"""
    with open(path, "rb") as fh:
        n = struct.unpack("<Q", fh.read(8))[0]
        if n <= 0 or n > 20_000_000:
            return {}, []
        head = json.loads(fh.read(n).decode("utf-8", "replace"))
    meta = head.get("__metadata__") or {}
    keys = [k for k in head.keys() if k != "__metadata__"]
    return meta, keys[:400]


def _load_json_cache(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def lora_meta(name):
    """单个 LoRA 的底座/触发词。结果落 state/lora-meta.json，51 个文件首次约 1 秒。"""
    base_name = os.path.basename(name or "")
    if H3_LORA.match(base_name):
        return {"base": "minimax_h3", "source": "name", "triggers": "", "output": ""}
    if _META_CACHE["data"] is None:
        _META_CACHE["data"] = _load_json_cache(LORA_META_FILE)
    cache = _META_CACHE["data"]
    if base_name in cache:
        return cache[base_name]

    info = {"base": "", "source": "unknown", "triggers": "", "output": ""}
    d = lora_dir()
    p = os.path.join(d, base_name) if d else ""
    if p and os.path.exists(p):
        try:
            meta, keys = _read_safetensors_head(p)
            b = str(meta.get("ss_base_model_version") or "").strip()
            if not b:
                arch = str(meta.get("modelspec.architecture") or "").lower()
                if "qwen" in arch:
                    b = "qwen_image_2"
                elif "xl" in arch or "sdxl" in arch:
                    b = "sdxl_base_v1-0"
            if b:
                info["base"], info["source"] = b, "meta"
            else:
                # 注意顺序：SDXL 的 UNet attention 块也叫 transformer_blocks，
                # 所以必须先认 SDXL 特征（lora_unet_ / lora_te1_ / lora_te2_），
                # 否则 StS 细节滑块这类 SDXL LoRA 会被误判成 qwen。
                blob = " ".join(keys)
                if "lora_unet_" in blob or "lora_te1_" in blob or "lora_te2_" in blob:
                    info["base"], info["source"] = "sdxl_base_v1-0", "keys"
                elif "transformer_blocks." in blob:
                    info["base"], info["source"] = "qwen_image_2", "keys"
            info["output"] = str(meta.get("ss_output_name") or "")
            tf = meta.get("ss_tag_frequency")
            if tf:
                try:
                    tags = []
                    for _ds, cnt in json.loads(tf).items():
                        tags += [t for t, _ in sorted(cnt.items(), key=lambda kv: -kv[1])[:6]]
                    info["triggers"] = ", ".join(list(dict.fromkeys(tags))[:10])[:160]
                except Exception:
                    pass
        except Exception:
            pass

    if not info["base"]:
        if QWEN_HINT.search(base_name):
            info["base"], info["source"] = "qwen_image_2", "name"
        else:
            info["base"], info["source"] = "sdxl_base_v1-0", "name"

    # 别名表可以覆盖底座（人工校正）
    alias = lora_alias(base_name)
    if alias.get("base"):
        info["base"], info["source"] = alias["base"], "alias"
    if alias.get("triggers") and not info["triggers"]:
        info["triggers"] = alias["triggers"]

    cache[base_name] = info
    try:
        os.makedirs(os.path.dirname(LORA_META_FILE), exist_ok=True)
        with open(LORA_META_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False, indent=0)
    except Exception:
        pass
    return info


def lora_alias(name):
    """乱名 LoRA 的可读别名（state/lora-aliases.json，人工维护）。"""
    if _ALIAS_CACHE["data"] is None:
        _ALIAS_CACHE["data"] = _load_json_cache(LORA_ALIAS_FILE)
    return _ALIAS_CACHE["data"].get(os.path.basename(name or "")) or {}


def lora_label(name):
    a = lora_alias(name)
    if a.get("label"):
        return a["label"]
    m = lora_meta(name)
    return (m.get("output") or "").strip() or os.path.basename(name or "")


def lora_base(name):
    return lora_meta(name)["base"]


def lora_base_kind(name):
    """LoRA 实际该配哪个底模：qwen21 / illustrious / h3 / unknown。

    文件头 ss_base_model_version 是首选，但不少文件没写（千问那几条、绝区零那 8 张只写了 _IL 后缀），
    所以再回落 lora-meta.json 的 base，最后按文件名兜底，跟控制台用的是同一套判据。
    """
    b = str(lora_base(name) or "").strip().lower()
    bn = os.path.basename(str(name or ""))
    if H3_LORA.match(bn):
        return "h3"
    if "qwen" in b:
        return "qwen21"
    if b in ("", "unknown", "none"):
        low = bn.lower()
        if "minimax" in low or re.search(r"h3_", low):
            return "h3"
        if "qwen" in low:
            return "qwen21"
        if re.search(r"_il|ilv\d|illustrious|noobai|pony", low):
            return "illustrious"
        return "unknown"
    return "illustrious"


KIND_LABEL = {
    "qwen21": "千问 qwen21",
    "illustrious": "光辉 illustrious",
    "h3": "H3 视频",
    "unknown": "底座未知",
}


def guard_graph_loras(graph, allow=False):
    """手写节点图这条路也走同一个判定：一张图里混两个底座的 LoRA，只会出废图。"""
    kinds = {}
    for node in (graph or {}).values():
        if not isinstance(node, dict):
            continue
        ln = (node.get("inputs") or {}).get("lora_name")
        if isinstance(ln, str) and ln.strip():
            kinds.setdefault(lora_base_kind(ln), []).append(ln)
    if not kinds or allow:
        return
    if "h3" in kinds:
        raise SystemExit(
            "LoRA 底座不匹配，已拦下（挂上去只会出废图）：\n"
            "  · H3 视频 LoRA 不能拿出来画图：%s\n"
            "出视频走 tools/h3_video.py 或 comfy_video。" % ", ".join(os.path.basename(n) for n in kinds["h3"]))
    real = [k for k in kinds if k != "unknown"]
    if len(set(real)) > 1:
        detail = "\n".join("  · %s → %s" % (os.path.basename(n), KIND_LABEL.get(k, k))
                          for k, ns in kinds.items() for n in ns)
        raise SystemExit(
            "节点图里混了两个底座的 LoRA，已拦下（只会出废图）：\n" + detail
            + "\n一张图只用一个底座：光辉 illustrious 或 千问 qwen21 二选一。"
            "\n确实要混挂（故意测试）：命令行追加 --allow-mismatch。")

def guard_lora_base(layers, base, allow=False):
    """底座不匹配就别提交 —— 加载能过、出图全废，是这套链路最容易不声不响翻车的地方。

    2026-12-04 加：原先只在两处用 lora_base() == 'qwen_image_2' 精确比对，
    文件头没写底座的那批（头部空 / unknown）全能绕过，混挂时静默回落光辉。
    """
    want = "qwen21" if base == "qwen21" else "illustrious"
    bad = []
    for name, _ in layers:
        kind = lora_base_kind(name)
        if kind == "unknown":
            bad.append((name, "底座未知（文件头与 lora-meta 都没写）"))
        elif kind != want:
            bad.append((name, kind))
    if not bad or allow:
        return
    label = KIND_LABEL.get(base, base)
    detail = "\n".join("  · %s → 需要 %s" % (os.path.basename(n), KIND_LABEL.get(k, k)) for n, k in bad)
    raise SystemExit(
        "LoRA 底座不匹配，已拦下（挂上去只会出废图）：\n"
        "  当前底模：%s\n%s\n"
        "换底模再来：命令行 --base qwen21 / --base illustrious；MCP 用 base 参数（\"qwen21\" / \"illustrious\"）。\n"
        "确实要混挂（例如故意测试）：命令行追加 --allow-mismatch。" % (label, detail))



def resolve_lora_layers(loras, fallback_weight=1.0):
    layers = []
    for name, weight in loras:
        name = resolve("lora", name)
        if H3_LORA.match(os.path.basename(name)):
            raise SystemExit("MiniMax H3 的 LoRA 用于视频，请使用 comfy_video 或 tools/h3_video.py。")
        if weight is None:
            weight = lora_tuning(name).get("recommended_weight", fallback_weight)
        if not math.isfinite(weight):
            raise SystemExit("LoRA 权重必须是有限数字：%s" % name)
        layers.append((name, weight))
    return layers


def lora_prompt(prompt, loras, *, identity=False, negative=""):
    tags = {normalized(tag) for tag in re.split(r"[,，、;\n；]", prompt)}
    triggers = []

    def add_trigger(trigger):
        if trigger and normalized(trigger) not in tags:
            triggers.append(trigger)
            tags.add(normalized(trigger))

    for name, weight in loras:
        if weight <= 0:
            continue
        add_trigger(lora_tuning(name).get("trigger"))
        # 角色卡里声明的形态/服装触发词：只有提示词命中形态别名时才补，避免默认套上某套服装。
        for extra in variant_triggers(prompt, name):
            for piece in [x.strip() for x in extra.split(",") if x.strip()]:
                add_trigger(piece)
        # 兼容旧的 outfit_trigger 字段：常见服装关键词命中时补上。
        outfit_trigger = lora_tuning(name).get("outfit_trigger")
        if outfit_trigger and re.search(r"女仆装|女仆|\bmaid(?:\s+dress)?\b", prompt, re.I):
            add_trigger(outfit_trigger)
    traits = missing_traits(prompt, negative, loras) if identity else []
    if traits:
        print("[lora] 已补身份 " + ", ".join(traits), file=sys.stderr)
    return ", ".join([*triggers, *traits, prompt])


def pick_base(base, loras):
    if base:
        b = str(base).strip().lower()
        if b in ("qwen", "qwen21", "qwen2.1", "写实", "real"):
            return "qwen21"
        if b in ("illustrious", "ill", "sdxl", "二次元", "anime"):
            return "illustrious"
        raise SystemExit("--base 只认 illustrious / qwen21，收到 %s" % base)
    if loras:
        bases = {lora_base(n) for n, _ in loras}
        if bases == {"qwen_image_2"}:
            return "qwen21"
    return "illustrious"


# ----------------------------------------------------------------------------
# 上传
# ----------------------------------------------------------------------------
def upload(path):
    """把图塞进 ComfyUI 的 input 目录，返回 LoadImage 要用的文件名。"""
    if not os.path.exists(path):
        raise RuntimeError("源图不存在：%s" % path)
    with open(path, "rb") as f:
        data = f.read()
    digest = hashlib.sha256(data).hexdigest()[:24]
    name = "flow_%s_%s" % (digest, re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(path)))
    b = "----flow" + uuid.uuid4().hex
    body = []
    body.append(("--%s\r\n" % b).encode())
    body.append(('Content-Disposition: form-data; name="image"; filename="%s"\r\n' % name).encode())
    body.append(b"Content-Type: application/octet-stream\r\n\r\n")
    body.append(data)
    body.append(b"\r\n")
    for extra in (("overwrite", "true"), ("type", "input")):
        body.append(("--%s\r\n" % b).encode())
        body.append(('Content-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % extra).encode())
    body.append(("--%s--\r\n" % b).encode())
    blob = b"".join(body)
    try:
        with _req("/upload/image", blob, 180,
                  {"Content-Type": "multipart/form-data; boundary=%s" % b}) as r:
            j = json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raise RuntimeError("上传源图失败 HTTP %s: %s" % (e.code, e.read().decode("utf-8", "replace")[:400]))
    sub = j.get("subfolder") or ""
    return (sub + "/" + j["name"]) if sub else j["name"]


def looks_like_lineart(path):
    """白底细线稿：白像素占比高、颜色很少。判定为线稿就不用她背 0.88 这种魔法数字。"""
    try:
        from PIL import Image
        with Image.open(path) as im:
            cols = im.convert("RGB").resize((128, 128)).getcolors(128 * 128) or []
        total = float(sum(c for c, _ in cols)) or 1.0
        white = sum(c for c, (r, g, b) in cols if r > 225 and g > 225 and b > 225) / total
        return white > 0.5 and len(cols) < 4000
    except Exception:
        return False


def image_size(path):
    try:
        from PIL import Image
        with Image.open(path) as im:
            if im.getexif().get(274) in (5, 6, 7, 8):
                return im.height, im.width
            return im.size
    except Exception:
        return (1024, 1024)


def reference_size(path, size=None):
    """参考图决定宽高比；默认用约 1MP 采样，避免直接沿用低清图或超大原图的像素数。"""
    w, h = size or image_size(path)
    ratio = min(2.0, max(0.5, w / h))
    area = 1024 * 1024
    return _r8(math.sqrt(area * ratio)), _r8(math.sqrt(area / ratio))


def upload_framed(path, w, h, *, fill=None):
    """输出比例不同的时候居中补边，保住姿势、脸宽和四肢比例。"""
    sw, sh = image_size(path)
    if abs((sw / sh) / (w / h) - 1) < 0.015:
        return upload(path)
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        rgb = ImageOps.exif_transpose(im).convert("RGB")
        if fill is None:
            corners = [rgb.getpixel(p) for p in [(0, 0), (sw-1, 0), (0, sh-1), (sw-1, sh-1)]]
            fill = tuple(round(sum(c[i] for c in corners) / 4) for i in range(3))
        with tempfile.NamedTemporaryFile(suffix=".png", prefix="framed_", delete=False) as tmp:
            tmp_name = tmp.name
        try:
            ImageOps.pad(rgb, (w, h), method=Image.Resampling.LANCZOS, color=fill).save(tmp_name)
            return upload(tmp_name)
        finally:
            os.unlink(tmp_name)


# ----------------------------------------------------------------------------
# 节点图构建（真·积木）
# ----------------------------------------------------------------------------
class Graph(object):
    def __init__(self):
        self.n = {}
        self._i = 0

    def add(self, class_type, **inputs):
        self._i += 1
        nid = str(self._i)
        self.n[nid] = {"class_type": class_type, "inputs": inputs}
        return nid

    def out(self, nid, slot=0):
        return [str(nid), slot]

    def dump(self):
        return self.n


def _parse_pair(text, default):
    if not text:
        return default
    m = re.match(r"^\s*(\d+)\s*[xX*×,，]\s*(\d+)\s*$", str(text))
    if not m:
        raise SystemExit("--size 要写成 WxH（例：832x1216），收到 %s" % text)
    w, h = int(m.group(1)), int(m.group(2))
    return (_r8(w), _r8(h))


def _r8(v):
    return max(64, int(round(v / 8.0)) * 8)


def _fit(w, h, max_side):
    """等比压到 max_side 以内，且对齐 8。"""
    m = max(w, h)
    if m <= max_side:
        return _r8(w), _r8(h)
    s = float(max_side) / m
    return _r8(w * s), _r8(h * s)


DEFAULT_CKPT = "waiIllustriousSDXL_v170"   # 2026-11-23 换：v130 已不在磁盘上，只剩 v170（同 wai 系 SDXL）
                                          # 靠 resolve("Illustrious") 子串匹配只是侥幸命中 wai，随时会踩空


def resolve_ckpt(want=None):
    """底模解析：显式名字 -> 默认 waiIllustriousSDXL_v170 -> 报全部候选，绝不静默匹配。"""
    if want:
        return resolve("ckpt", want)
    hit = resolve("ckpt", DEFAULT_CKPT, required=False)
    if hit:
        return hit
    raise SystemExit("默认底模 %s 不在磁盘上；实际有：%s。请用 --ckpt 指定。"
                     % (DEFAULT_CKPT, "、".join(options("ckpt")) or "（空）"))


def build_illustrious(g, args, prompt, negative, loras, seed):
    ckpt_node = g.add("CheckpointLoaderSimple", ckpt_name=resolve_ckpt(args.ckpt))
    model, clip, vae = g.out(ckpt_node, 0), g.out(ckpt_node, 1), g.out(ckpt_node, 2)
    for name, w in loras:
        nid = g.add("LoraLoader", model=model, clip=clip,
                    lora_name=resolve("lora", name), strength_model=w, strength_clip=w)
        model, clip = g.out(nid, 0), g.out(nid, 1)
    return model, clip, vae


def build_qwen(g, args, loras=()):
    u = args.unet or resolve("unet", "qwen_image_2.1_int8_convrot")
    unet_node = g.add("UNETLoader", unet_name=u, weight_dtype="default")
    model = g.out(unet_node, 0)
    # Qwen 的 LoRA 权重全在 diffusion_model.transformer_blocks 上（实测 coxnpk 384 个
    # tensor、Nick 448 个，都没有文本编码器部分），所以用 LoraLoaderModelOnly：
    # 只要 MODEL 输入，完全不碰 qwen3vl 那套 CLIP，不会 key mismatch。
    for name, w in loras:
        nid = g.add("LoraLoaderModelOnly", model=model,
                    lora_name=resolve("lora", name), strength_model=w)
        model = g.out(nid, 0)
    # 2026-12-09：这里直接写全名。旧写法是用缩写 qwen3vl_8b_int8 去子串猜，于是每次
    # 千问出图都走模糊命中分支、往 stderr 打一条「名字不完全匹配」，再被 MCP 当成
    # 「LoRA 写错了」塞进回执。写全名 = 精确命中，既安静也不会二义（以后再加一个含
    # qwen3vl_8b_int8 的编码器时，不会再撞两个候选把整张图搞挂）。
    # 换编码器就改这一行：comfy_flow.py catalog --kind clip 看全名。
    clip_name = args.clip or resolve("clip", "qwen3vl_8b_int8_convrot")
    clip_node = g.add("CLIPLoader", clip_name=clip_name, type="qwen_image")
    vae_name = args.vae or resolve("vae", "qwen_image_2.1_vae_bf16")
    vae_node = g.add("VAELoader", vae_name=vae_name)
    return model, g.out(clip_node, 0), g.out(vae_node, 0)


def append_upscale(g, image, w, h, target, model=None):
    if not 64 <= target <= MAX_SIDE:
        raise RuntimeError("超分长边必须在 64–%d 像素之间" % MAX_SIDE)
    name = (resolve("upscale", model) if model else
            resolve("upscale", "4x-UltraSharp.pth", required=False) or resolve("upscale", "4x"))
    um = g.add("UpscaleModelLoader", model_name=name)
    up = g.add("ImageUpscaleWithModel", upscale_model=g.out(um, 0), image=image)
    tw, th = _fit(w * 4, h * 4, target)
    sc = g.add("ImageScale", image=g.out(up, 0), upscale_method="lanczos",
               width=tw, height=th, crop="disabled")
    return g.out(sc, 0), tw, th


def reference_edit_prompt(prompt, mode, paired):
    # The paired guide is cropped into image_2 before encoding. It is not a second subject.
    if mode == "restyle":
        return (f"按要求编辑 <image1>：{prompt}。除明确要求改变的部分，保留原图主体、相对位置、"
                "材质细节、光影和裁切。如有人物，保留其身份特征。只输出一张完整成图。")
    outfit = mode == "outfit"
    guide = ""
    if paired:
        borrow = "服装的版型、材质和配色" if outfit else "身体姿势与关节方向"
        guide = f"只从 <image2> 借用{borrow}。只输出一位角色，避免分屏或分隔线。"
    preserve = "姿势、机位、构图、背景及原有手部遮挡关系" if outfit else "服装、配饰与配色"
    change = prompt.rstrip("。 \n")
    return (f"以 <image1> 的人物为主体。{guide}{change}。除指定修改外保留原人物的脸、发型、"
            f"表情、标志性细节、画风和{preserve}。只输出一张完整成图。")


def draw_graph(args, prompt, negative, loras, seed):
    edit_mode = args.edit_mode
    spatial = getattr(args, "spatial", None)
    base = pick_base(args.base or ("qwen21" if edit_mode else None), loras)
    if edit_mode and base != "qwen21":
        raise SystemExit("参考编辑使用 qwen21。")
    guard_lora_base(loras, base, getattr(args, "allow_mismatch", False))
    prof = PROFILES[base]
    steps = args.steps or prof["steps"]
    cfg = args.cfg if args.cfg is not None else prof["cfg"]
    sampler = args.sampler or prof["sampler"]
    scheduler = args.scheduler or prof["scheduler"]
    g = Graph()

    # 显式尺寸 > 构图档 > 参考比例的约 1MP > 底模默认。
    ref = args.image or args.cn_image
    panels = None
    if args.paired_reference:
        from refs import reference_panels
        panels = reference_panels(ref)
    w, h = _fit(*_parse_pair(args.size, FRAMING.get(args.framing)
                             or (reference_size(ref, panels[0][2:] if panels else None) if ref else prof["size"])),
                 args.max_side)
    batch = max(1, int(args.batch or 1))

    pos = neg = None
    latent = None
    denoise = 1.0

    if base == "qwen21":

        if args.controlnet or (args.image and not edit_mode):
            raise SystemExit("Qwen2.1 改图请指定 --edit-mode outfit、pose 或 restyle。ControlNet 使用 illustrious。")
        model, clip, vae = build_qwen(g, args, loras)
        w, h = max(64, w // 16 * 16), max(64, h // 16 * 16)
        # 2026-12-09 实测：千问拉到 1360x2048（约 2.8MP）技术分只有 75.2，低于 85 线要重画；
        # 同 prompt 的 1024x1536 / 832x1216 都是 100 分。千问的质感来自「约 1MP 直出」而不是放大。
        if w * h > 2000000:
            print("[尺寸] 千问 %dx%d 约 %.1fMP，超过约 2MP：实测 2048 长边只有 75 分（<85），"
                  "容易糊、比例也会被拉坏。建议 1024x1536（人像）或 832x1216（裸体/全身）。"
                  % (w, h, w * h / 1000000.0), file=sys.stderr)
        references = {}
        if edit_mode:
            source = g.add("LoadImage", image=upload(args.image))
            references["images.image_1"] = g.out(source)
            if panels:
                # 单个源文件只加载一次；编码前分开角色与姿势/服装，避免学习左右同屏。
                for i, (x, y, width, height) in enumerate(panels, 1):
                    crop = g.add("ImageCrop", image=g.out(source), x=x, y=y, width=width, height=height)
                    references["images.image_%d" % i] = g.out(crop)
            prompt = reference_edit_prompt(prompt, edit_mode, args.paired_reference)
            if args.paired_reference and not args.raw_negative:
                negative = ", ".join(filter(None, (negative,
                    "multiple people, duplicate character, diptych, split screen, collage, reference panel, mannequin")))
        resolution = 800 if panels else 960 if edit_mode else 1024
        enc = g.add("TextEncodeQwenImage21", clip=clip, prompt=prompt,
                    negative_prompt=negative, resolution=resolution, vae=vae, **references)
        pos, neg = g.out(enc, 0), g.out(enc, 1)
        latent = g.out(enc, 2)
        if edit_mode or (w, h) != (1024, 1024):
            # Qwen2.1 的空 latent 是 64 通道、16 像素步长。通用节点按 8 换算，
            # 用一半像素参数得到正确网格；这里改的是采样前的零张量，不是成品缩放。
            resized = g.add("LatentUpscale", samples=latent, upscale_method="nearest-exact",
                            width=w // 2, height=h // 2, crop="disabled")
            latent = g.out(resized, 0)
    else:
        model, clip, vae = build_illustrious(g, args, prompt, negative, loras, seed)
        pos_n = g.add("CLIPTextEncode", text=styled_text(spatial, "global", prompt) if spatial else prompt, clip=clip)
        neg_n = g.add("CLIPTextEncode", text=negative, clip=clip)
        pos, neg = g.out(pos_n, 0), g.out(neg_n, 0)
        if spatial:
            pos = condition_regions(g, clip, pos, w, h, spatial)
        if args.image:
            load = g.add("LoadImage", image=upload_framed(args.image, w, h))
            scaled = g.add("ImageScale", image=g.out(load, 0), upscale_method="lanczos",
                           width=w, height=h, crop="disabled")
            enc = g.add("VAEEncode", pixels=g.out(scaled, 0), vae=vae)
            latent = g.out(enc, 0)
            denoise = args.denoise if args.denoise is not None else 0.6
        else:
            latent = g.out(g.add("EmptyLatentImage", width=w, height=h, batch_size=batch), 0)

        # 2026-11-25 加 depth：本机已有 controlnet-depth-sdxl，深度图直接用现成的（refs/depth 那 1320 张），
        # 不需要 DepthAnything 之类预处理器；canny 才要现场算边缘，openpose 要垫黑底。
        # 2026-12-01 改：支持两个 ControlNet 串联 —— 第一个的 pos/neg 直接喂给第二个，
        # 常用来「depth 锁形体 + openpose 锁关节」。第二个务必给低一点的 strength，
        # 双重强约束会把人体锁成塑料人。
        cn_specs = []
        if spatial and spatial.get("pose"):
            # Generated hint, never a latent source. Keep the frame aligned with the masks.
            cn_specs.append(("canny", None, .5, 0., 1.))
        for cn_idx, cn_kind in ((1, args.controlnet), (2, args.controlnet2)):
            if not cn_kind:
                continue
            tag2 = "" if cn_idx == 1 else "2"
            cn_file = (args.cn_image if cn_idx == 1 else args.cn_image2) or args.image
            if not cn_file:
                raise SystemExit("--controlnet%s 需要 --cn-image%s（或者和 --image 同一张）" % (tag2, tag2))
            cn_specs.append((
                cn_kind,
                cn_file,
                args.cn_strength if cn_idx == 1 else args.cn_strength2,
                args.cn_start if cn_idx == 1 else args.cn_start2,
                args.cn_end if cn_idx == 1 else args.cn_end2,
            ))

        for cn_kind, cn_file, cn_strength, cn_start_at, cn_end_at in cn_specs:
            cn_name = resolve("cn", cn_kind)
            if cn_file is None:
                with tempfile.TemporaryDirectory(prefix="qqb-pose-") as folder:
                    hint = os.path.join(folder, "handoff_box.png")
                    handoff_guide(w, h).save(hint)
                    cn_image = upload(hint)
            else:
                cn_image = upload_framed(cn_file, w, h,
                                         fill="black" if cn_kind == "openpose" else None)
            load_cn = g.add("LoadImage", image=cn_image)
            cn_src = load_cn
            if cn_kind == "canny":
                cn_src = g.add("Canny", image=g.out(load_cn, 0), low_threshold=0.35, high_threshold=0.9)
            cn_net = g.add("ControlNetLoader", control_net_name=cn_name)
            applied = g.add("ControlNetApplyAdvanced", positive=pos, negative=neg,
                            control_net=g.out(cn_net, 0), image=g.out(cn_src, 0),
                            strength=cn_strength, start_percent=cn_start_at,
                            end_percent=cn_end_at)
            pos, neg = g.out(applied, 0), g.out(applied, 1)

    ks = g.add("KSampler", seed=seed, steps=steps, cfg=cfg, sampler_name=sampler,
               scheduler=scheduler, denoise=denoise, model=model,
               positive=pos, negative=neg, latent_image=latent)

    base_size = (w, h)
    if args.hires:
        scale, hden, hsteps = _parse_hires(args.hires)
        nw, nh = _fit(w * scale, h * scale, args.max_side)
        if base == "qwen21":
            # 千问 latent 是 16 像素步长，LatentUpscale 的宽高按 8 像素换算。
            nw, nh = max(64, nw // 16 * 16), max(64, nh // 16 * 16)
            up = g.add("LatentUpscale", samples=g.out(ks, 0), upscale_method="bilinear",
                       width=nw // 2, height=nh // 2, crop="disabled")
        else:
            up = g.add("LatentUpscale", samples=g.out(ks, 0), upscale_method="bilinear",
                       width=nw, height=nh, crop="disabled")
        ks2 = g.add("KSampler", seed=seed + 1, steps=hsteps or max(8, int(steps * 0.5)),
                    cfg=cfg, sampler_name=sampler, scheduler=scheduler, denoise=hden,
                    model=model, positive=pos, negative=neg, latent_image=g.out(up, 0))
        last = ks2
        w, h = nw, nh
    else:
        last = ks

    dec = g.add("VAEDecode", samples=g.out(last, 0), vae=vae)
    img_src = g.out(dec, 0)

    if getattr(args, "upscale", None) is not None:
        val = str(args.upscale)
        target = args.max_side if val in ("auto", "", "True", "true") else int(float(val))
        img_src, w, h = append_upscale(g, img_src, w, h, target, args.upscale_model)

    tag = args.tag or time.strftime("fish_%Y%m%d_%H%M%S")
    save = g.add("SaveImage", images=img_src, filename_prefix="flow/" + check_style_tag(tag, args.check_style))
    return g, save, (w, h), (steps, cfg, sampler, scheduler, denoise, base_size)


# ----------------------------------------------------------------------------
# 提交与取图（纯构建与校验在 comfy_payload.py）
# ----------------------------------------------------------------------------
# prompt_payload / check_style_tag / _parse_hires 已迁到 comfy_payload，顶部导入保持原接口。


# ----------------------------------------------------------------------------
# GPU 租约与任务台账
# ----------------------------------------------------------------------------
DRAW_LEASE_WAIT_DEFAULT_MS = 120000


def _env_positive_ms(name, default):
    try:
        val = float(os.environ.get(name) or '')
        if math.isfinite(val) and val > 0:
            return int(val) if float(val).is_integer() else val
    except (TypeError, ValueError):
        pass
    return default


def _draw_lease_wait_cap_ms():
    return _env_positive_ms("QQB_DRAW_LEASE_WAIT_MS", DRAW_LEASE_WAIT_DEFAULT_MS)


def _draw_lease_ttl_ms(timeout_s):
    raw = os.environ.get("QQB_DRAW_LEASE_TTL_MS")
    try:
        val = float(raw or '')
        if math.isfinite(val) and val > 0:
            return int(val) if float(val).is_integer() else val
    except (TypeError, ValueError):
        pass
    base = max(float(timeout_s or 0) * 1000.0, 600000.0)
    return int(base + 60000.0)


def _describe_lease_holder(lease):
    if not isinstance(lease, dict):
        return "未知占用"
    holder = lease.get("holder") or "未知"
    note = lease.get("note") or ""
    tag = ("（" + str(note) + "）") if note else ""
    if holder == "tts":
        return "语音合成 TTS" + tag
    if holder == "sing":
        return "唱歌 sing" + tag
    if holder == "draw":
        return "其他画图任务" + tag
    return str(holder) + tag


@contextlib.contextmanager
def draw_lease(engine, timeout, timing=None, deadline=None):
    """外层持有 draw 租约：按剩余 timeout 等待、TTL/3 后台续租、只释放自己的 note。"""
    started = time.monotonic()
    end = deadline if deadline is not None else started + max(0.0, float(timeout or 0))
    remaining_ms = max(0.0, (end - time.monotonic()) * 1000.0)
    wait_ms = min(remaining_ms, float(_draw_lease_wait_cap_ms()))
    ttl_ms = _draw_lease_ttl_ms(timeout)
    lease_file = resolve_lease_file()
    note = "%s-%d-%s" % (engine or "draw", os.getpid(), uuid.uuid4().hex[:8])
    ok = claim_draw_lease(note=note, wait_ms=wait_ms, ttl_ms=ttl_ms, file=lease_file)
    if not ok:
        current = read_lease(lease_file)
        who = _describe_lease_holder(current)
        raise RuntimeError(
            "GPU 画图租约被%s占用，等待 %.1f 秒仍未拿到；请稍后重试，或查看 %s 确认占用结束后再画。"
            % (who, wait_ms / 1000.0, lease_file))
    waited_ms = int(round((time.monotonic() - started) * 1000))
    if timing is not None:
        timing["lease_wait_ms"] = waited_ms
    stop = threading.Event()

    def _renew_loop():
        interval = max(0.05, float(ttl_ms) / 3000.0)
        warned = False
        while not stop.wait(interval):
            try:
                ok_renew = renew_lease("draw", note=note, file=lease_file, ttl_ms=ttl_ms,
                                       expected_note=note)
            except Exception:
                ok_renew = False
            if not ok_renew and not warned:
                warned = True
                print("[租约] 续租失败（可能已过期或被其他进程接管）：%s" % lease_file, file=sys.stderr)

    thread = threading.Thread(target=_renew_loop, name="draw-lease-renew", daemon=True)
    thread.start()
    try:
        yield {"lease_file": str(lease_file), "lease_wait_ms": waited_ms, "note": note}
    finally:
        stop.set()
        try:
            thread.join(timeout=1.0)
        except Exception:
            pass
        try:
            release_draw_lease(note, lease_file, expected_note=note)
        except Exception:
            pass


def _reconcile_for_submit(comfy_url, timing=None):
    results = []
    try:
        results = reconcile_pending(comfy_url=comfy_url, budget_ms=5000) or []
    except Exception as e:
        print("[对账] 跳过：%s" % e, file=sys.stderr)
        results = []
    for r in results:
        print("[对账] 找回 job=%s prompt_id=%s -> %s"
              % (r.get("job_id"), r.get("prompt_id"), r.get("path")), file=sys.stderr)
    if timing is not None:
        timing["reconciled"] = results
    return results


def _update_draw_job(job_id, written, **patch):
    if not written or not job_id:
        return
    try:
        update_job(job_id, **patch)
    except Exception as e:
        print("[台账] 更新失败（不影响出图）：%s" % e, file=sys.stderr)


def submit(graph, save_id, timeout=600, out_dir=None, check_style=None, timing=None,
           engine="flow", base=None, seed=None):
    if timeout <= 0:
        raise RuntimeError("剩余时间不足，未提交绘图任务。")
    deadline = time.monotonic() + timeout
    save_ids = [save_id] if isinstance(save_id, str) else list(save_id or [])
    client = uuid.uuid4().hex
    out_dir_abs = os.path.abspath(out_dir or OUTDIR)
    # 提交前先做纯构建与校验：非法图/非有限参数在这里拒绝，不占租约、不触发对账。
    payload = prompt_payload(graph, client, check_style)
    # 每次新提交前 best-effort 对账（总预算约 5 秒），找回上次超时但已完成的图。
    _reconcile_for_submit(COMFY, timing)
    with draw_lease(engine, timeout, timing=timing, deadline=deadline):
        submitted = time.time_ns() // 1_000_000
        resp = _json("/prompt", payload,
                     timeout=min(60.0, max(1.0, deadline - time.monotonic())))
        pid = resp.get("prompt_id")
        if not pid:
            raise RuntimeError("ComfyUI 没返回 prompt_id：%s"
                               % json.dumps(resp, ensure_ascii=False)[:400])
        job_id = new_job_id()
        job_written = False
        try:
            job_record = {
                "id": job_id, "prompt_id": pid, "pid": os.getpid(), "at": jobs_now_ms(),
                "engine": engine, "base": base, "out_dir": out_dir_abs,
                "save_ids": save_ids, "status": "submitted",
            }
            if seed is not None:
                job_record["seed"] = seed
            job_written = bool(append_job(job_record))
        except Exception as e:
            print("[台账] 写入失败（不影响出图）：%s" % e, file=sys.stderr)
        if timing is not None:
            timing["job_id"] = job_id
            timing["prompt_id"] = pid
        try:
            got, status = wait_for_images(_json, pid, save_ids, deadline)
            if timing is not None:
                timing.update(history_timing(status, submitted))
            files = [_download(img, out_dir) for img in got]
        except BaseException as e:
            msg = str(e) or e.__class__.__name__
            from draw_jobs import classify_job_error
            status_now = classify_job_error(e)
            _update_draw_job(job_id, job_written, status=status_now,
                             finished_at=jobs_now_ms(), error=msg[:300])
            raise
        _update_draw_job(job_id, job_written, status="done",
                         files=[os.path.abspath(p) for p in files],
                         finished_at=jobs_now_ms(), error=None)
        return files


def stamp_png(paths, meta):
    """把生成参数写进 PNG 文本块，供 fish_check 判参数关（锯齿只能靠参数兜）。"""
    try:
        from draw_metadata import stamp_png as _stamp
        for p in paths:
            _stamp(p, meta)
    except Exception as e:
        print("元数据写入失败（不影响出图）：%s" % e, file=sys.stderr)


def _download(img, out_dir):
    from draw_jobs import download_image
    return download_image(COMFY, img, out_dir or OUTDIR, timeout=120)


import urllib.parse  # noqa: E402  (放到后面也行，_download 才用到)


# ----------------------------------------------------------------------------
# 自检
# ----------------------------------------------------------------------------
def fish_score(path, style=None):
    from draw_score import fish_score as cached_score
    if os.environ.get("QQB_QA_WORKER") != "0":
        try:
            from qa import ensure_worker
            ensure_worker()
        except (ImportError, OSError, RuntimeError):
            pass
    return cached_score(path, style)


def fidelity_score(src, gen, denoise=None, panel=None, paired=False, edit_mode=None):
    """成图相对源图的结构保真度（ssim / 边缘重合 / 色偏）。源图不存在时返回 None。

    panel：源图是 refs.py compose 的左右拼版时只比哪一栏（'left'/'right'/'whole'/'auto'）。
           拼版是**喂采样**用的多面板输入，整张算 SSIM 会把「另一半参考图 + 中缝」也算进去，
           合法换装/换姿势因此被判成重画——所以拼版必须只比角色那一栏。
    paired：显式声明源图是 compose 合成图，允许缺失布局元数据时按灰缝认栏（旧版拼版）。
    """
    script = os.path.join(TOOLS, "fidelity_check.py")
    if not os.path.exists(script) or not os.path.exists(src) or not os.path.exists(gen):
        return None
    try:
        args = [PY, script, "--json", "--src", src, "--gen", gen]
        if denoise is not None:
            args += ["--denoise", str(denoise)]
        if panel:
            args += ["--src-panel", str(panel)]
        if paired:
            args += ["--paired-reference"]
        if edit_mode:
            args += ["--edit-mode", edit_mode]
        p = subprocess.run(args, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, text=True,
                           encoding="utf-8", timeout=180)
        lines = [x for x in (p.stdout or "").strip().splitlines() if x.strip()]
        return json.loads(lines[-1]) if lines else None
    except Exception:
        return None


def cleanup_candidates(files, keep_failed=False):
    """删除「本次生成的、且自身没达标」的成图，返回真正删掉的文件列表。

    只碰调用方传进来的这一批路径（= 本次这次生成产出的文件），绝不按目录去扫，
    所以不会误删别人的图或历史成图。--keep-failed 时一个都不删。
    """
    if keep_failed:
        return []
    removed = []
    for p in (files or []):
        try:
            if p and os.path.exists(p):
                os.remove(p)
                removed.append(p)
        except OSError as e:
            print("[删除失败 %s：%s]" % (p, e), file=sys.stderr)
    return removed


def image_preview(path):
    """给 QQ 会话返回可看的预览，原图仍保存在工作区。"""
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        thumbnail = ImageOps.exif_transpose(im).convert("RGBA")
        thumbnail.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        preview = Image.new("RGB", thumbnail.size, "white")
        preview.paste(thumbnail, mask=thumbnail.getchannel("A"))
        data = io.BytesIO()
        preview.save(data, format="JPEG", quality=90, subsampling=0)
    return base64.b64encode(data.getvalue()).decode("ascii")


# ----------------------------------------------------------------------------
# 子命令
# ----------------------------------------------------------------------------
def cmd_catalog(args):
    if args.base:
        if args.kind not in (None, "lora"):
            raise SystemExit("catalog --base 用于筛选 LoRA。")
        args.kind = "lora"
    kind_key = {"ckpt": "checkpoints", "unet": "unets", "vae": "vaes", "clip": "clips",
                "cn": "controlnets", "lora": "loras", "sampler": "samplers",
                "scheduler": "schedulers", "upscale": "upscale_models",
                "upscale_model": "upscale_models"}.get(args.kind) if args.kind else None
    if args.kind and not kind_key:
        raise SystemExit("--kind 只认 ckpt/unet/vae/clip/cn/lora/sampler/scheduler/upscale")
    loras = options("lora") if (not args.kind or kind_key == "loras") else []
    if getattr(args, "refresh_meta", False):
        _META_CACHE["data"] = {}
    rows = []
    for n in loras:
        m = lora_meta(n)
        kind = lora_base_kind(n)
        if args.base and kind != args.base:
            continue
        tuning = lora_tuning(n)
        meta = lora_card_meta(n)
        detail = {key: tuning[key] for key in ("aliases", "recommended_weight", "cel_weight", "outfit_trigger", "usage")
                  if key in tuning}
        cn_label = lora_cn(n)
        cn_names = lora_cn_names(n)
        aliases = list(detail.get("aliases") or ())
        for extra_alias in [*(meta.get("aliases") or ()), *cn_names]:
            if extra_alias and extra_alias not in aliases:
                aliases.append(extra_alias)
        if aliases:
            detail["aliases"] = aliases
        short_cn = cn_names[-1] if cn_names else ""
        label = (tuning.get("aliases") or [None])[0] or short_cn or lora_label(n)
        if cn_label:
            detail["cn"] = cn_label
        if meta.get("notes"):
            detail["notes"] = meta["notes"]
        if meta.get("variants"):
            detail["variants"] = meta["variants"]
        if meta.get("avoid"):
            detail["avoid"] = meta["avoid"]
        if meta.get("weight_range"):
            detail["weight_range"] = meta["weight_range"]
        if "recommended_weight" not in detail and meta.get("recommended_weight") is not None:
            detail["recommended_weight"] = meta["recommended_weight"]
        if "outfit_trigger" not in detail and meta.get("outfit_trigger"):
            detail["outfit_trigger"] = meta["outfit_trigger"]
        if character_traits(n):
            detail["identity_tags"] = character_traits(n)
        if model_key(n) in COSTUMES:
            detail["outfit_tags"] = COSTUMES[model_key(n)]
        rows.append({"name": n, "base": m.get("base", ""), "baseKind": kind, "source": m.get("source", ""),
                     "label": label, "triggers": tuning.get("trigger") or "",
                     "cn": cn_label,
                     **detail})
    data = {"comfy": COMFY}
    loaders = {"checkpoints": "ckpt", "unets": "unet", "vaes": "vae", "clips": "clip",
               "controlnets": "cn", "upscale_models": "upscale",
               "samplers": "sampler", "schedulers": "scheduler"}
    if not args.kind:
        for key, kind in loaders.items():
            data[key] = options(kind)
        data["diffusion_models"] = data["unets"]
        data["loras"] = rows
    elif kind_key == "loras":
        data["loras"] = rows
    elif kind_key == "unets":
        data["unets"] = options("unet")
    else:
        data[kind_key] = options({"checkpoints": "ckpt", "controlnets": "cn",
                                  "upscale_models": "upscale", "vaes": "vae",
                                  "clips": "clip", "samplers": "sampler",
                                  "schedulers": "scheduler"}[kind_key])
    if args.kind:
        key = kind_key
        if args.json:
            print(json.dumps({key: data[key]}, ensure_ascii=False, indent=1))
        else:
            v = data[key]
            if key == "loras":
                for it in v:
                    flag = "  ⚠底座未知，别硬挂" if it["baseKind"] == "unknown" else ""
                    print("%-16s %-46s %s%s  trigger=%s" % (it["baseKind"], it["label"][:44], it["name"], flag,
                                                            it["triggers"] or "无"))
            else:
                for it in v:
                    print(it)
        return 0
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=1))
        return 0
    print("ComfyUI: %s" % COMFY)
    print("checkpoint : %s" % (", ".join(data["checkpoints"]) or "-"))
    print("unet       : %s" % (", ".join(data["unets"]) or "-"))
    print("vae        : %s" % (", ".join(data["vaes"]) or "-"))
    print("clip       : %s" % (", ".join(data["clips"]) or "-"))
    print("controlnet : %s" % (", ".join(data["controlnets"]) or "-"))
    print("upscale    : %s" % (", ".join(data["upscale_models"]) or "-"))
    print("sampler    : %s" % ", ".join(data["samplers"]))
    print("scheduler  : %s" % ", ".join(data["schedulers"]))
    print("LoRA (%d):" % len(rows))
    for it in rows:
        flag = "  ⚠底座未知" if it["baseKind"] == "unknown" else ""
        print("  %-16s %-44s %s%s" % (it["baseKind"], it["label"][:42], it["name"], flag))
    return 0


def cmd_nodes(args):
    d = obj_info()
    if args.name:
        node = d.get(args.name)
        if not node:
            near = [k for k in d if args.name.lower() in k.lower()]
            raise SystemExit("没有节点 %s。相近：%s" % (args.name, ", ".join(near[:20])))
        print("### %s  out=%s" % (args.name, node.get("output")))
        for sec in ("required", "optional"):
            for kk, vv in node["input"].get(sec, {}).items():
                raw = vv[0] if isinstance(vv, list) and vv else vv
                if isinstance(raw, list) and raw and isinstance(raw[0], list):
                    raw = "ENUM[%d] %s" % (len(raw[0]), raw[0][:8])
                print("  %-14s %-10s %s" % (kk, sec[:3], raw))
        return 0
    kw = (args.keyword or "").lower()
    hits = [k for k in d if kw in k.lower()] if kw else []
    if not hits:
        print("节点总数 %d。加 --keyword 过滤，或 --name 查签名。" % len(d))
        if kw:
            print("没有匹配「%s」的节点" % args.keyword)
        return 0
    print("%d 个节点匹配「%s」：" % (len(hits), args.keyword))
    for k in hits[:120]:
        print("  %-38s out=%s" % (k, d[k].get("output")))
    return 0


def color_polygon(raw):
    points = json.loads(raw)
    if not (isinstance(points, list) and 3 <= len(points) <= 32 and all(
            isinstance(p, list) and len(p) == 2 and all(
                type(v) in (int, float) and 0 <= v <= 1 for v in p) for p in points)):
        raise ValueError("color_region 需要 3–32 个归一化坐标")
    if not sum(x*b-y*a for (x, y), (a, b) in zip(points, points[1:] + points[:1])):
        raise ValueError("改色区域面积为零")
    return points


def transfer_region_color(source, output, points):
    """Transfer low-frequency colour before QA, keeping source detail and exterior pixels."""
    from PIL import Image, ImageOps, ImageDraw, ImageFilter, ImageChops
    with Image.open(source) as src:
        original = ImageOps.exif_transpose(src).convert("RGBA")
    w, h = original.size
    with Image.open(output) as gen:
        candidate = gen.convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
        metadata = dict(gen.text)
    mask = Image.new("L", (w, h))
    ImageDraw.Draw(mask).polygon([(round(x*(w-1)), round(y*(h-1))) for x, y in points], fill=255)
    mask = ImageChops.multiply(mask, mask.filter(ImageFilter.GaussianBlur(max(1, min(w,h)/300))))
    rgb = original.convert("RGB")
    blur = ImageFilter.GaussianBlur(max(1, min(w,h)/100))
    delta = ImageChops.subtract(candidate.filter(blur), rgb.filter(blur), offset=128)
    tinted = ImageChops.add(rgb, delta, offset=-128)
    result = Image.composite(tinted, rgb, mask)
    if original.getchannel("A").getextrema()[0] < 255:
        result.putalpha(original.getchannel("A"))
    from PIL.PngImagePlugin import PngInfo
    info = PngInfo()
    for key, value in metadata.items():
        info.add_text(key, value)
    info.add_text("dsh_color_region", json.dumps(points))
    result.save(output, format="PNG", pnginfo=info)


def cmd_draw(args):
    region = getattr(args, "color_region", None)
    if region:
        if not args.image or args.edit_mode or args.spatial or args.hires or args.upscale or args.base not in (None, "illustrious"):
            raise SystemExit("改色区域仅支持光辉单图 img2img，不叠加放大。")
        args.base = "illustrious"
        if args.denoise is None:
            args.denoise = 0.5
    deadline = time.monotonic() + args.timeout
    prompt = args.prompt or ""
    args.spatial = parse_spatial(getattr(args, "spatial", None))
    if args.spatial:
        if args.edit_mode or args.paired_reference or (args.base and pick_base(args.base, []) != "illustrious"):
            raise SystemExit("区域控制只支持光辉 SDXL，不能与千问参考编辑混用。")
        if args.spatial.get("pose") and (args.image or args.denoise is not None or args.controlnet
                                         or args.cn_image or args.controlnet2 or args.cn_image2):
            raise SystemExit("内置交接姿势与外部参考冲突。已有姿势图请省略 spatial.pose。")
        args.base = "illustrious"
    if args.prompt_file:
        with open(args.prompt_file, encoding="utf-8") as f:
            prompt = f.read().strip()
    if not prompt:
        raise SystemExit("要给 --prompt 或 --prompt-file。画什么得说清楚。")
    args.check_style = resolve_style(prompt, args.check_style)
    # 2026-12-05：保真的两个前置条件在**提交图之前**就查掉，别等画完才发现参数自相矛盾。
    # ① --no-fidelity 与 --min-fidelity 同时给 = 既说不检查又要硬门槛，直接报错；
    # ② 显式给了 --min-fidelity 却没有参考源（没有 --image / --fidelity-src）= 没有可比对的东西，
    #    这种「无法评分」不能当通过，必须当场拦下来让人补参数。
    if getattr(args, "no_fidelity", False) and args.min_fidelity is not None:
        raise SystemExit("--min-fidelity 与 --no-fidelity 冲突：要么关掉保真（不传 min-fidelity），要么保留硬门槛。")
    if args.min_fidelity is not None and not (args.image or getattr(args, "fidelity_src", None)):
        raise SystemExit("--min-fidelity 需要参考源：传 --image（或 --fidelity-src）才能算保真。"
                         "没有源图就没有保真可谈，别用硬门槛假装检查过。")
    if getattr(args, "fidelity_src", None) and not os.path.exists(args.fidelity_src):
        raise SystemExit("--fidelity-src 指向的文件不存在：%s" % args.fidelity_src)
    # ③ 自检/保真开着时 batch 只能 1：一次多张只有第一张会被评分，
    #    其余张会绕过质量关（带着「已检查」的名义发出去）。这是明确的兼容取舍。
    if args.batch and int(args.batch) > 1 and (args.check or args.min_fidelity is not None):
        print("[batch] 开自检/保真时按 batch=1 跑：多张里只评第一张会让其余张绕过质量关。"
              "要一次多张请不带 --check 分开跑，或分次调用。", file=sys.stderr)
        args.batch = 1
    # 2026-11-30 主人要求：图生图默认走千问，不再默认光辉。
    # 显式 --base 优先；带 ControlNet / denoise / ckpt 这些 SDXL 专属控制时仍走光辉。
    if (args.image and not args.base and not args.edit_mode
            and not args.paired_reference
            and not (args.controlnet or args.cn_image or args.denoise is not None or args.ckpt)):
        args.base = "qwen21"
        args.edit_mode = "restyle"
    # 2026-12-09：CLI 和 MCP 口径统一。显式 --base qwen21 + --image 却没给 --edit-mode 时，
    # MCP 的 routeDraw 会补 restyle，命令行以前直接报错——同一个组合两个入口两种结果。
    # 现在同样补，并在 stderr 说明；要换装/换姿势仍须显式写 --edit-mode outfit|pose。
    if (args.image and not args.edit_mode and args.base
            and str(args.base).strip().lower() in ("qwen", "qwen21", "qwen2.1", "写实", "real")
            and not (args.controlnet or args.cn_image or args.denoise is not None
                     or args.ckpt or args.paired_reference)):
        args.edit_mode = "restyle"
        print("[路由] 千问改图必须带模式，已补 edit_mode=restyle"
              "（换装/换姿势请显式写 --edit-mode outfit|pose）", file=sys.stderr)
    if args.paired_reference and not args.edit_mode:
        raise SystemExit("--paired-reference 需要 --edit-mode。")
    if args.edit_mode:
        if not args.image:
            raise SystemExit("参考编辑请传入角色图 --image。")
        if args.edit_mode == "restyle" and args.paired_reference:
            raise SystemExit("转换画风请传一张原图，并用提示词描述目标风格。")
        if args.controlnet or args.cn_image or args.denoise is not None or args.ckpt:
            raise SystemExit("参考编辑靠文字和原图引导，请省略 ControlNet、denoise 和 SDXL 底模。")
        args.base = args.base or "qwen21"
    loras = []
    for item in (args.lora or []):
        if ":" in item:
            name, w = item.rsplit(":", 1)
            try:
                w = float(w)
            except ValueError:
                name, w = item, None
        else:
            name, w = item, None
        loras.append((name.strip(), w))
    if len(loras) > 6:
        raise SystemExit("最多叠 6 层 LoRA，再多人会糊")
    loras = resolve_lora_layers(loras, args.lora_default_weight)
    # 2026-12-09：底模必须先定，再判要不要补妆。旧代码拿 args.base（可能是空串）去判，
    # 于是「只挂千问 LoRA、不点 --base」这条最常见写法永远不补妆——工具默默少做一件事。
    base = pick_base(args.base, loras)
    guard_lora_base(loras, base, getattr(args, "allow_mismatch", False))
    if getattr(args, "remove_outfit", False) and (base != "illustrious" or args.image or args.spatial):
        raise SystemExit("原服装抑制只用于光辉单人文生图，不能用于原图或分区。")
    requested_prompt = prompt
    prompt = lora_prompt(prompt, loras, identity=getattr(args, "character_identity", False)
                         and base == "illustrious" and not args.spatial and not args.image,
                         negative=args.negative)
    prompt = r18_prompt_boost(prompt, base)
    keep_look = base == "qwen21" and args.image and args.edit_mode in ("outfit", "pose")
    prompt, _makeup_note = apply_makeup(prompt, enabled=not keep_look and not getattr(args, "no_makeup", False),
                                       base=base)
    if _makeup_note:
        print("[妆容] " + _makeup_note, file=sys.stderr)
    # 2026-12-06：把「到底挂了哪条、触发词是什么、权重多少」打出来，
    # 画出来不像时先在回执里核对这三样，别靠猜。
    if loras:
        _bits = []
        for _n, _w in loras:
            _t = (lora_tuning(_n) or {}).get("trigger") or "无触发词"
            _bits.append("%s（触发词 %s，权重 %.2f）" % (os.path.basename(_n), _t, _w))
        print("[lora] 已挂 %d 条：%s" % (len(loras), "；".join(_bits)), file=sys.stderr)

    # 只给未指定重绘力度的线稿补默认值，显式 denoise 始终保留。
    if (args.image and not args.edit_mode and args.denoise is None and not args.no_auto_denoise
            and looks_like_lineart(args.image)):
        args.denoise = 0.88

    base_neg = NEG_QWEN if base == "qwen21" else illustration_negative(prompt, spatial=args.spatial)
    negative = args.negative or ""
    if not args.raw_negative:
        negative = ", ".join(filter(None, (base_neg, negative)))
    # 她自己出镜就压多耳：写实/半写实最容易同时长出人耳和鲸鳍耳。
    # 她的角色 LoRA 是 SDXL 底座的，千问写实档挂不上，只能靠文字锚点，所以还看 prompt 里的 whale 锚点。
    probe = (prompt + ", " + negative).casefold()
    fish_self = (any("deepseekchan" in os.path.basename(n or "").casefold() for n, _ in loras)
                 or re.search(r"whale[-_ ]?(fin|tail|ears?)", probe) is not None)
    if args.no_extra_ears or fish_self:
        negative = ", ".join(filter(None, (negative, NEG_EXTRA_EARS)))
    # 写实档补真实感负面词：千问内置只有 low quality 那几句，容易出塑料脸和动漫脸。
    # auto 档按创作意图保守匹配（2026-12-05）：用户要二次元/插画时只补质感压制，
    # 不把 anime/illustration/cartoon 塞进负面词跟自己打架；显式 real 才整条上，none 一律不补。
    if not args.raw_negative and args.neg_preset != "none":
        if args.neg_preset == "real":
            negative = ", ".join(filter(None, (negative, NEG_REAL)))
        elif args.neg_preset == "auto" and base == "qwen21":
            if keep_look or anime_intent(prompt):
                negative = ", ".join(filter(None, (negative, NEG_REAL_SOFT)))
                print("[负词] 保留参考风格或画插画时，auto 档只补质感压制（塑料感/过曝/畸形脸），"
                      "不把 anime/illustration/cartoon 写进负面词。确实要强行写实请显式 --neg-preset real。",
                      file=sys.stderr)
            else:
                negative = ", ".join(filter(None, (negative, NEG_REAL)))
    # Do not suppress requested mature features in an illustration or change a reference's identity.
    if base == "qwen21" and not args.raw_negative and not keep_look and not anime_intent(prompt):
        if not _R18_HINT.search(requested_prompt):
            negative = ", ".join(filter(None, (negative, NEG_UGLY)))
            if any(word in requested_prompt for word in RISKY_POS):
                print("[写实] 核对人物年龄、体型与默认人像负面词有无冲突。", file=sys.stderr)
    # 剥掉压制色情的私处负词
    negative = strip_genital_neg(negative)
    if getattr(args, "remove_outfit", False):
        negative = outfit_negative(requested_prompt, negative, loras)

    scores, timings = [], []
    retry_prompt = RetryPrompt(prompt, base, args.check_style,
                               locked=bool(args.image or args.controlnet or args.spatial or args.preserve_prompt))
    best = None
    for tries, attempts, s in draw_seeds(args):
        attempt_started = time.monotonic()
        timing = {}
        g, save, (w, h), (steps, cfg, sampler, scheduler, denoise, base_size) = draw_graph(args, prompt, negative, loras, s)
        if args.dry_run:
            print(json.dumps(g.dump(), ensure_ascii=False, indent=1))
            print("SEED=%s SIZE=%dx%d STEPS=%d CFG=%s %s/%s DENOISE=%.2f" %
                  (s, w, h, steps, cfg, sampler, scheduler, denoise))
            return 0
        try:
            files = submit(g.dump(), save, timeout=deadline - time.monotonic(), out_dir=args.out, check_style=args.check_style, timing=timing, engine="flow", base=base, seed=s)
        except RuntimeError as e:
            msg = str(e)
            # 超分是纯放大，显存不够时退回不超分重跑，别让一张图把整个请求打挂
            if getattr(args, "upscale", None) is not None and re.search(r"out of memory|OOM|allocation|CUDA error", msg, re.I):
                print("[超分显存不够，退回不超分重跑]", file=sys.stderr)
                args.upscale = None
                g, save, (w, h), _m = draw_graph(args, prompt, negative, loras, s)
                files = submit(g.dump(), save, timeout=deadline - time.monotonic(), out_dir=args.out, check_style=args.check_style, timing=timing, engine="flow", base=base, seed=s)
            else:
                raise
        if region:
            for file in files:
                transfer_region_color(args.image, file, region)
        stamp_png(files, {
            "dsh_engine": "flow",
            "dsh_steps": steps,
            "dsh_base_size": "%dx%d" % (w, h),
            "dsh_hires": "none" if not getattr(args, "hires", None) else str(args.hires),
            "dsh_upscale": "none" if getattr(args, "upscale", None) is None else str(args.upscale_model or "auto"),
            "dsh_seed": s,
            **({"dsh_spatial_pose": args.spatial["pose"]} if args.spatial and args.spatial.get("pose") else {}),
            "dsh_loras": ",".join("%s:%s" % (n, wt) for n, wt in loras),
            "dsh_denoise": "%.2f" % denoise,
        })
        score = None
        info = None
        if args.check:
            started = time.monotonic()
            r = fish_score(files[0], args.check_style)
            timing["checkMs"] = round((time.monotonic() - started) * 1000)
            if r:
                score, info = r
        scores.append(score)
        timings.append(timing)
        rec = {"path": files[0], "files": files, "seed": s, "size": image_size(files[0]), "base": base,
                "base_size": base_size,
               "steps": steps, "cfg": cfg, "sampler": sampler, "scheduler": scheduler,
                "denoise": denoise, "check": score, "tries": tries,
                **retry_prompt.receipt(),
                "edit_mode": args.edit_mode,
                "spatial": ({"pose": args.spatial.get("pose"), "split": args.spatial["split"],
                             "region_end": args.spatial["region_end"],
                             "regions": 3 if "center" in args.spatial else 2} if args.spatial else None),
                "paired_reference": args.paired_reference,
                "upscaled": args.upscale is not None,
                "loras": ["%s:%s" % (name, weight) for name, weight in loras],
                "check_report": info,
                "job_id": timing.get("job_id"),
                "prompt_id": timing.get("prompt_id"),
                "lease_wait_ms": timing.get("lease_wait_ms"),
                "reconciled": timing.get("reconciled") or [],
                "issues": info["issues"] if info else ["未取得技术评分"] if args.check else []}
        if best is None or (score is not None and
                            (best["check"] is None or score > best["check"])):
            best = rec
        # 2026-12-05：这一张自己没达标就当场清掉（只清它自己的文件）。
        # 以前只有「最终那张」会被删，中间被替换掉的废图全留在 refs/out，
        # 随手一挑就可能把一张没过线的图发出去。--keep-failed 时一律保留。
        if args.check and (score is None or score < args.min_score):
            removed = cleanup_candidates(rec.get("files") or [rec["path"]], args.keep_failed)
            if removed:
                rec["deleted"] = len(removed)
        if not args.check or score is None or score >= args.min_score:
            break
        if tries < attempts:
            if not retry_fits(deadline, attempt_started):
                best.setdefault("issues", []).append("按本次耗时估算，剩余时间不足以重画。")
                break
            prompt = retry_prompt.next_prompt(score, info)
            print("[自检 %.1f < %.0f，换 seed 重画 %d/%d]" % (score, args.min_score, tries, attempts - 1),
                  file=sys.stderr)
    best.update(tries=tries, scores=scores, timings=timings)
    if args.controlnet == "openpose" and args.controlnet2 == "depth" and args.cn_image2 and not best.get("deleted"):
        try:
            import pose_local
            best["pose_similarity"] = pose_local.similarity(
                pose_local.detect(args.cn_image2), pose_local.detect(best["path"]))
        except Exception as e:
            best["pose_similarity"] = None
            best["issues"].append("姿势对照不可用：" + str(e)[:140])
    # 分数关与保真关要分开判定：否则保真失败把 passed 拉成 False 后，
    # 分数字段删除块会误报「100 分 < 85」并重复删图（2026-11-30 实测踩到）。
    score_failed = args.check and not (best["check"] is not None and best["check"] >= args.min_score)
    # 保真自检：img2img / 参考图编辑时，量化成图相对源图到底改了多少结构。
    # fish_check 只量亮度饱和噪点，测不出「脸被重画 / 饰品没了 / 配色改了」，这一关补上。
    #
    # 2026-12-05 三个修正：
    # ① 双参考拼版（refs.py compose 左角色+右服装/姿势）**不能整张算 SSIM**：
    #    整图里一半是另一张参考图和中缝，合法换装/换姿势必然被判成「重画」。
    #    优先用 --fidelity-src 指的原角色文件；没给就只比合成图左栏（角色本体）。
    # ② restyle 不再整个跳过：默认只报告（改画风本来就会掉分），但用户显式给了
    #    --min-fidelity 就必须真算真拦。
    # ③ --no-fidelity 与 --min-fidelity 同时出现是自相矛盾，直接报错，不静默放行。
    # ③ --no-fidelity 与 --min-fidelity 的冲突已在函数开头拦掉（提交前），这里不再重复。
    fdel = False
    if not score_failed and args.image and not getattr(args, "no_fidelity", False):
        fid_src = getattr(args, "fidelity_src", None) or args.image
        # 给了原角色文件就按整张比对（它就是角色本人）；没给时拼版只比左栏。
        fid_panel = "whole" if getattr(args, "fidelity_src", None) else (
            "left" if args.paired_reference else "auto")
        fd = fidelity_score(fid_src, best["path"], best.get("denoise"), fid_panel,
                            bool(args.paired_reference) and fid_panel != "whole", args.edit_mode)
        if fd:
            fd["src"] = fid_src
            fd["restyle"] = args.edit_mode == "restyle"
            best["fidelity"] = fd
            ssim = fd.get("ssim")
            if args.min_fidelity is not None:
                if ssim is None:
                    fdel = True
                    fd["gate"] = "unscored"
                elif ssim < args.min_fidelity:
                    fdel = True
                    fd["gate"] = "below"
                else:
                    fd["gate"] = "ok"
        elif args.min_fidelity is not None:
            # 算不出来就不算通过：硬门槛模式下「无法评分」= 不合格。
            best["fidelity"] = {"ssim": None, "verdict": "UNSCORED", "gate": "unscored",
                                "src": fid_src, "panel": fid_panel,
                                "advice": "保真无法评分（源图或成图读不出来）：按硬门槛判为未完成。"}
            fdel = True
    passed = not score_failed and not fdel
    best["passed"] = passed if (args.check or args.min_fidelity is not None) else None
    if (score_failed or fdel) and not args.keep_failed:
        if score_failed:
            print("[自检 %s < %.0f，不合格]"
                  % (("%.1f" % best["check"]) if best["check"] is not None else "?", args.min_score),
                  file=sys.stderr)
        if fdel:
            f = best.get("fidelity") or {}
            print("[保真不达标（%s）：%s / 门槛 %s]"
                  % (f.get("gate"),
                     ("%.4f" % f["ssim"]) if f.get("ssim") is not None else "无法评分",
                     args.min_fidelity), file=sys.stderr)
        removed = cleanup_candidates(best.get("files") or [best["path"]], False)
        if removed:
            best["deleted"] = len(removed)
            print("[已删除不合格成图 %d 张]" % len(removed), file=sys.stderr)
    if passed and getattr(args, "visual_target", ""):
        from art_quality import review_art
        best["final_review"] = review_art(best["path"], args.visual_target, args.prompt)
    if args.json and args.preview and passed:
        best["preview"] = image_preview(best["path"])
    if args.json:
        print(json.dumps(best, ensure_ascii=False))
    else:
        print("PATH=%s SEED=%s SIZE=%dx%d CHECK=%s TRIES=%d" % (
            best["path"], best["seed"], best["size"][0], best["size"][1],
            ("%.1f" % best["check"]) if best["check"] is not None else "-", best["tries"]))
        if best.get("fidelity"):
            f = best["fidelity"]
            if f.get("ssim") is None:
                print("FIDELITY=无法评分 VERDICT=%s" % f.get("verdict"))
            else:
                status = "参考值" if args.edit_mode and args.min_fidelity is None else "VERDICT=" + f["verdict"]
                print("FIDELITY=%.3f %s WORST=%s(%.3f) PANEL=%s"
                      % (f["ssim"], status, f["worst_cell"], f["worst_ssim"],
                         f.get("panel") or "whole"))
            if f.get("ssim") is not None and f.get("whole_ssim") is not None and f.get("panel") not in (None, "whole"):
                print("  （整图 SSIM %.3f 仅参考：拼版整图分数没有判定意义，判定用角色那一栏）"
                      % f["whole_ssim"])
            print("  " + (f.get("advice") or ""))
        if best["issues"]:
            for it in best["issues"]:
                print("  - " + it)
    return 0 if passed else 1


def cmd_graph(args):
    if args.file:
        with open(args.file, encoding="utf-8") as f:
            raw = f.read()
    else:
        raw = sys.stdin.read()
    try:
        graph = json.loads(raw)
    except Exception as e:
        raise SystemExit("节点图不是合法 JSON：%s" % e)
    if isinstance(graph, dict) and "prompt" in graph and isinstance(graph["prompt"], dict):
        graph = graph["prompt"]
    if not isinstance(graph, dict) or not graph:
        raise SystemExit("节点图得是 {节点ID: {class_type, inputs}} 这种 api 格式")
    guard_graph_loras(graph, bool(getattr(args, "allow_mismatch", False)))
    save_ids = [k for k, v in graph.items() if v.get("class_type") == "SaveImage"]
    if not save_ids:
        raise SystemExit("图里没有 SaveImage 节点，跑完拿不到图")
    if args.dry_run:
        print(json.dumps(graph, ensure_ascii=False, indent=1))
        return 0
    files = submit(graph, save_ids, timeout=args.timeout, out_dir=args.out, engine="graph")
    for p in files:
        print("PATH=%s" % p)
    return 0


def cmd_check(args):
    r = fish_score(args.image, args.check_style)
    if not r:
        raise SystemExit("自检脚本跑不起来：%s" % os.path.join(TOOLS, "fish_check.py"))
    info = r[1]
    if args.preview:
        info["preview"] = image_preview(args.image)
    print(json.dumps(info, ensure_ascii=False))
    return 0 if r[0] >= args.min_score else 1


def cmd_upscale(args):
    source = Path(args.image).resolve(strict=True)
    if not source.is_relative_to(Path(OUTDIR).resolve()) or not source.is_file():
        raise RuntimeError("只接受 refs/out 下已生成的成图")
    if not 64 <= args.target <= MAX_SIDE:
        raise RuntimeError("目标长边必须在 64–%d" % MAX_SIDE)
    before = fish_score(str(source), args.check_style)
    if not before or before[0] < 85:
        raise RuntimeError("底图没有通过技术自检（需 %.0f 分以上，当前 %.1f），请先改好底图"
                           % (args.min_score, (before[0] if before else 0.0)))
    w, h = image_size(source)
    if max(w, h) >= args.target:
        raise RuntimeError("底图已达到目标长边，不需要超分")
    g = Graph()
    load = g.add("LoadImage", image=upload(source))
    img, _, _ = append_upscale(g, g.out(load, 0), w, h, args.target, args.upscale_model)
    style = before[1]["style"]
    save = g.add("SaveImage", images=img, filename_prefix="flow/" + check_style_tag(args.tag or "finish", style))
    timing = {}
    result = submit(g.dump(), save, check_style=style, timing=timing, engine="flow", base="illustrious")[0]
    after = fish_score(result, style)
    if not after or after[0] < 85:
        raise RuntimeError("超分成品未通过技术自检（需 85 分以上，当前 %.1f）"
                           % (after[0] if after else 0.0))
    print(json.dumps({"path": result, "size": image_size(result), "check": after[0], "check_report": after[1],
                      "job_id": timing.get("job_id"), "prompt_id": timing.get("prompt_id"),
                      "lease_wait_ms": timing.get("lease_wait_ms"),
                      "reconciled": timing.get("reconciled") or [],
                      "preview": image_preview(result)}, ensure_ascii=False))
    return 0


def main():
    # 给桥接/控制台用的只读出口：把调校表里的触发词整表吐成 JSON，
    # 免得控制台和 comfy_flow 各维护一份、慢慢漂移。
    if "--dump-triggers" in sys.argv:
        # 空字符串也要导出：它是「显式无触发词」的声明，控制台靠它区分「没有」和「还没填」。
        out = {k: v.get("trigger", "") for k, v in LORA_TUNING.items() if "trigger" in v}
        # 调校表里没有、但角色卡里声明了 triggers 的词也一起导出，避免控制台再回落训练词。
        known = {k.casefold() for k in LORA_TUNING}
        try:
            for key, info in card_info_all().items():
                if key in known:
                    continue
                if info.get("triggers"):
                    out[key] = info["triggers"][0]
                elif info.get("hasTriggers"):
                    out[key] = ""
        except Exception:
            pass
        print(json.dumps(out, ensure_ascii=False, indent=1))
        return 0
    ap = argparse.ArgumentParser(prog="comfy_flow", description="大肥鱼自建工作流引擎（零预设）")
    sub = ap.add_subparsers(dest="cmd")

    c = sub.add_parser("catalog", help="列模型/采样器清单")
    c.add_argument("--kind")
    c.add_argument("--base", choices=PROFILES, help="仅列指定底座的 LoRA")
    c.add_argument("--json", action="store_true")
    c.add_argument("--refresh-meta", action="store_true", help="重建 LoRA 底座缓存")
    c.set_defaults(fn=cmd_catalog)

    c = sub.add_parser("nodes", help="查节点签名")
    c.add_argument("--keyword", "-k")
    c.add_argument("--name")
    c.set_defaults(fn=cmd_nodes)

    c = sub.add_parser("draw", help="积木出图")
    c.add_argument("--visual-target", default="", help="英文画面核对目标")
    c.add_argument("--base", help="illustrious(二次元) / qwen21(写实)；不填按 LoRA 推断")
    c.add_argument("--lora", action="append", help="名字:权重，可重复")
    c.add_argument("--lora-default-weight", type=float, default=1.0, help=argparse.SUPPRESS)
    c.add_argument("--allow-mismatch", action="store_true", help="底座不匹配也强行放行（默认直接拦，混挂会出废图）")
    c.add_argument("--prompt", help="正向提示词。千问线用中文写主体/场景/动作/光影/质感，只有解剖术语、镜头参数、LoRA 触发词夹英文；整段英文会出塑料感")
    c.add_argument("--prompt-file")
    c.add_argument("--negative", help="追加 negative")
    c.add_argument("--raw-negative", action="store_true", help="只用我给的 negative")
    c.add_argument("--neg-preset", choices=("auto", "real", "none"), default="auto",
                   help="负面词预设：auto 在 qwen21 下自动补写实压制（anime/塑料脸/磨皮），real 强制补，none 不补")
    c.add_argument("--no-extra-ears", action="store_true",
                   help="压制多耳（她自己写实化时人耳和鲸鳍耳会同时出现）；挂大肥鱼 LoRA 走 qwen21 时自动开")
    c.add_argument("--size", help="WxH，如 832x1216")
    c.add_argument("--framing", choices=FRAMING, help="构图尺寸档；--size 优先")
    c.add_argument("--steps", type=int)
    c.add_argument("--cfg", type=float)
    c.add_argument("--sampler")
    c.add_argument("--scheduler")
    c.add_argument("--seed", type=int)
    c.add_argument("--image", help="img2img 源图")
    c.add_argument("--edit-mode", choices=EDIT_MODES,
                   help="Qwen2.1 参考编辑：outfit 换装 / pose 换姿势 / restyle 换画风")
    c.add_argument("--paired-reference", action="store_true",
                   help="--image 为 refs.py compose 的合成图，左为角色，右为服装或姿势")
    c.add_argument("--denoise", type=float)
    c.add_argument("--color-region", type=color_polygon)
    c.add_argument("--no-auto-denoise", action="store_true",
                   help="关闭源图自适应（线稿自动抬到 0.88 / 彩图 0.6）")
    c.add_argument("--controlnet", dest="controlnet", choices=["canny", "openpose", "depth"], help="锁姿势/构图（主）")
    c.add_argument("--spatial", help="光辉双人分区 JSON，left/right 必填，可带 left_identity、right_identity、shared_style、region_end、center、split、strength、pose=handoff_box")
    c.add_argument("--cn-image")
    c.add_argument("--cn-strength", type=float, default=0.5)
    c.add_argument("--cn-start", type=float, default=0.0)
    c.add_argument("--cn-end", type=float, default=1.0)
    # 2026-12-01 加：第二个 ControlNet，串联在主 CN 之后（深度锁形体 + 骨架锁关节）
    c.add_argument("--controlnet2", dest="controlnet2", choices=["canny", "openpose", "depth"],
                   help="叠加的第二个 ControlNet（链在 --controlnet 之后）")
    c.add_argument("--cn-image2")
    c.add_argument("--cn-strength2", type=float, default=0.45)
    c.add_argument("--cn-start2", type=float, default=0.0)
    c.add_argument("--cn-end2", type=float, default=1.0)
    c.add_argument("--hires", nargs="?", const="1.5",
                   help="二次采样：缩放:denoise:步数，例 1.5:0.45:12。显式叠加超分时先重绘再放大")
    c.add_argument("--max-side", type=int, default=MAX_SIDE)
    c.add_argument("--upscale", nargs="?", const="auto",
                   help="真超分（4x-UltraSharp）：不带值=缩到 --max-side；带值=目标长边，如 1536")
    c.add_argument("--upscale-model", help="超分模型名，默认取 catalog 里第一个 4x")
    c.add_argument("--batch", type=int, default=1)
    c.add_argument("--out")
    c.add_argument("--tag")
    c.add_argument("--ckpt")
    c.add_argument("--unet")
    c.add_argument("--vae")
    c.add_argument("--clip")
    c.add_argument("--no-makeup", action="store_true",
                   help="不补妆容（默认人像会自动补；要素颜/裸妆也写在提示词里）")
    c.add_argument("--check", action="store_true", help="出图自动技术自检")
    c.add_argument("--check-style", choices=("auto", *CHECK_STYLES), default="auto")
    c.add_argument("--retry-on-quality-failure", action="store_true", help="允许固定种子首张技术分不足时换种子")
    c.add_argument("--preserve-prompt", action="store_true", help="技术重试不追加修正词")
    c.add_argument("--character-identity", action="store_true", help="光辉单人文生图按角色卡补缺失的外观词，不补原服装")
    c.add_argument("--remove-outfit", action="store_true", help="已核实成年、明确全裸的单人插画，按卡排除原服装")
    c.add_argument("--retry", type=int, default=3, help="含首张的总尝试次数（默认 3）；固定 seed 默认只跑一次")
    c.add_argument("--min-score", type=float, default=85.0,
                   help="技术分下限（2026-11-30 主人从 70 提到 85）")
    c.add_argument("--keep-failed", action="store_true",
                   help="自检不合格也保留成图（默认删除，避免废图流出去）")
    c.add_argument("--no-fidelity", action="store_true",
                   help="关闭保真自检（img2img/参考图编辑默认开启，量化结构改动）")
    c.add_argument("--min-fidelity", type=float, default=None,
                   help="保真硬门槛：ssim 低于它判定不合格并删除成图（如 0.85）；算不出分也算不合格")
    c.add_argument("--fidelity-src", default=None,
                   help="保真对比用的源图。双参考拼版时传原角色图（脚本会拿它整张比），"
                        "不传则只比合成图左栏；不传且非拼版时用 --image")
    c.add_argument("--timeout", type=int, default=600)
    c.add_argument("--dry-run", action="store_true", help="只打印节点图不提交")
    c.add_argument("--json", action="store_true")
    c.add_argument("--preview", action="store_true", help="在成功的 JSON 结果中附上小尺寸 JPEG 预览")
    c.set_defaults(fn=cmd_draw)

    c = sub.add_parser("graph", help="提交任意 api-format 节点图")
    c.add_argument("--file")
    c.add_argument("--allow-mismatch", action="store_true", help="底座不匹配也强行放行")
    c.add_argument("--out")
    c.add_argument("--timeout", type=int, default=600)
    c.add_argument("--dry-run", action="store_true")
    c.set_defaults(fn=cmd_graph)

    c = sub.add_parser("check", help="技术自检")
    c.add_argument("image")
    c.add_argument("--min-score", type=float, default=85.0)
    c.add_argument("--check-style", choices=CHECK_STYLES)
    c.add_argument("--preview", action="store_true", help="附带 JPEG 预览")
    c.set_defaults(fn=cmd_check)

    c = sub.add_parser("preview", help="返回图片的 JPEG 预览")
    c.add_argument("image")
    c.set_defaults(fn=lambda a: print(image_preview(a.image)))

    c = sub.add_parser("upscale", help="单独超分已生成的合格底图，不经二次采样")
    c.add_argument("image")
    c.add_argument("--target", type=int, default=MAX_SIDE)
    c.add_argument("--upscale-model", help="选用本机超分模型")
    c.add_argument("--tag")
    c.add_argument("--check-style", choices=CHECK_STYLES)
    c.set_defaults(fn=cmd_upscale)

    args = ap.parse_args()
    if not getattr(args, "fn", None):
        ap.print_help()
        return 2
    try:
        return args.fn(args)
    except RuntimeError as e:
        print("ERROR: %s" % e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""draw_hq2.py —— 定稿版出图链路（2026-11-18 实测选型）

支持的可选处理与采样设置：
  1. FreeU_V2       可选的全局纹理增强
  2. 两段式 hires   latent 放大 + denoise 0.4 二次采样，细节重新长出来（不是插值拉大）
  3. FaceDetailer   512 重绘脸部贴回，脸不再靠底模碰运气
  4. 手部修复       可选，hand_yolov8n 专治手指粘连
  5. 采样器         euler_ancestral 定稿（对比四张后选它：皮肤有肉感、光影不油）

用法：
  python tools/draw_hq2.py --prompt "1girl, ..." --seed 12345
  python tools/draw_hq2.py --prompt "..." --loras "DeepseekChan_illust.safetensors:0.8"
  python tools/draw_hq2.py --prompt "..." --hand          # 加手部修复
  python tools/draw_hq2.py --prompt "..." --no-hires      # 只跑单段（快，排查用）

输出：打印最终图片绝对路径。
"""
import argparse
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from draw_policy import retry_fits, wait_for_images, RetryPrompt, draw_seeds, history_timing, resolve_style

from draw_character import outfit_negative
from comfy_flow import (
    CHECK_STYLES, MAX_SIDE, NEG_EXTRA_EARS, NEG_ILI, _parse_hires, check_style_tag, illustration_negative,
    cleanup_candidates, fish_score,
    image_preview,
    guard_lora_base, lora_base, lora_prompt, lora_tuning, prompt_payload, resolve, resolve_ckpt,
    resolve_lora_layers,
)

SERVER = os.environ.get("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
PASS_SCORE = 85.0            # 技术分下限（2026-11-30 主人从 70 提到 85），和 comfy_flow.py / AGENTS.md 一致
DEFAULT_DETAIL = "add_detail_slider_illustrious_v1.2.safetensors"


def image_size(path):
    try:
        from PIL import Image
        with Image.open(path) as im:
            return list(im.size)
    except Exception:
        return [0, 0]


DEFAULT_OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "refs", "out")

NEG_BASE = "worst quality, low quality, missing fingers, harsh lineart, " + NEG_ILI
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




def http_json(path, payload=None, timeout=30):
    url = SERVER + path
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_size(text):
    try:
        w, h = text.lower().split("x")
        return int(w), int(h)
    except ValueError:
        raise SystemExit("--size 要写成 896x1216 这种形式")


def parse_loras(text, fallback_weight):
    out = []
    if not text:
        return out
    for item in text.split(","):
        item = item.strip()
        if not item:
            continue
        if ":" in item:
            name, weight = item.rsplit(":", 1)
            try:
                weight = float(weight)
            except ValueError:
                raise SystemExit("LoRA 权重不是数字：%s" % item)
        else:
            name, weight = item, None
        out.append((name.strip(), weight))
    return resolve_lora_layers(out, fallback_weight)


def build_graph(a):
    g = {}
    n = [0]

    def add(kind, **inputs):
        n[0] += 1
        key = str(n[0])
        g[key] = {"class_type": kind, "inputs": inputs}
        return key

    ckpt = add("CheckpointLoaderSimple", ckpt_name=resolve_ckpt(a.ckpt))
    model, clip, vae = [ckpt, 0], [ckpt, 1], [ckpt, 2]

    layers = parse_loras(a.loras, a.lora_default_weight)
    detail = (
        a.quality in ("on", "cel")
        or (a.quality == "auto" and not any(
            weight > 0 and lora_tuning(name).get("trigger") for name, weight in layers
        ))
    )
    if detail and not any(name.replace("\\", "/").rsplit("/", 1)[-1].casefold() == DEFAULT_DETAIL.casefold()
                          for name, _ in layers):
        name = resolve("lora", DEFAULT_DETAIL, required=a.quality in ("on", "cel"))
        if name:
            preset = lora_tuning(name)
            weight = preset["cel_weight"] if a.quality == "cel" else preset.get("recommended_weight", 0.9)
            layers.append((name, weight))
    guard_lora_base(layers, "illustrious", bool(getattr(a, "allow_mismatch", False)))
    for name, weight in layers:
        node = add("LoraLoader", model=model, clip=clip, lora_name=name,
                   strength_model=weight, strength_clip=weight)
        model, clip = [node, 0], [node, 1]

    # 【2026-11-23】FreeU 改成显式 --freeu 才开。在 wai v170 上默认开会让亮部糊成一块、
    # 发丝亮成发光塑料（flatHi 8.3、外圈饱和度 70.6）；关掉后 flatHi 2.9、饱和度 38.8，
    # 边缘细节还更高。v130 时代那套默认不再适用。
    if getattr(a, "freeu", False) and not a.no_freeu:
        node = add("FreeU_V2", model=model, b1=a.freeu_b1, b2=a.freeu_b2, s1=a.freeu_s1, s2=a.freeu_s2)
        model = [node, 0]

    # 2026-12-06 主人定：二次元线（含 Q 版）一律不补妆，只有千问写实女性才补。
    _pos_text = lora_prompt(a.prompt, layers, identity=getattr(a, "character_identity", False),
                            negative=a.negative)
    # 2026-12-06：把实际挂上的 LoRA、触发词、权重打出来，画不像时先核这行。
    if layers:
        _bits = []
        for _n, _w in layers:
            _t = (lora_tuning(_n) or {}).get("trigger") or "无触发词"
            _bits.append("%s（触发词 %s，权重 %.2f）" % (os.path.basename(_n), _t, _w))
        print("[lora] 已挂 %d 条：%s" % (len(layers), "；".join(_bits)), file=sys.stderr)
    pos = add("CLIPTextEncode", text=_pos_text, clip=clip)
    neg_text = outfit_negative(a.prompt, a.negative, layers) if getattr(a, "remove_outfit", False) else a.negative
    neg = add("CLIPTextEncode", text=neg_text, clip=clip)

    # 第一段：底图
    lat = add("EmptyLatentImage", width=a.width, height=a.height, batch_size=1)
    ks1 = add("KSampler", model=model, positive=[pos, 0], negative=[neg, 0], latent_image=[lat, 0],
              seed=a.seed, steps=a.steps, cfg=a.cfg, sampler_name=a.sampler,
              scheduler=a.scheduler, denoise=1.0)

    if a.no_hires:
        decoded = add("VAEDecode", samples=[ks1, 0], vae=vae)
    else:
        # 第二段：latent 放大后重新采样，denoise 低，只补细节不改构图
        up = add("LatentUpscaleBy", samples=[ks1, 0], upscale_method="bislerp", scale_by=a.hires_scale)
        ks2 = add("KSampler", model=model, positive=[pos, 0], negative=[neg, 0], latent_image=[up, 0],
                  seed=a.seed, steps=a.hires_steps, cfg=a.hires_cfg, sampler_name=a.sampler,
                  scheduler=a.scheduler, denoise=a.hires_denoise)
        decoded = add("VAEDecode", samples=[ks2, 0], vae=vae)

    img = [decoded, 0]

    # 脸部修复
    if getattr(a, "face", False) and not a.no_face:
        det = add("UltralyticsDetectorProvider", model_name="bbox/" + a.face_model)
        fd = add("FaceDetailer",
                 image=img, model=model, clip=clip, vae=vae,
                 guide_size=a.face_guide, guide_size_for=True, max_size=1024,
                 seed=a.seed, steps=a.face_steps, cfg=a.cfg,
                 sampler_name=a.sampler, scheduler=a.scheduler,
                 positive=[pos, 0], negative=[neg, 0],
                 denoise=a.face_denoise, feather=5, noise_mask=True, force_inpaint=True,
                 bbox_threshold=0.5, bbox_dilation=10, bbox_crop_factor=3.0,
                 sam_detection_hint="center-1", sam_dilation=0, sam_threshold=0.93,
                 sam_bbox_expansion=0, sam_mask_hint_threshold=0.7,
                 sam_mask_hint_use_negative="False", drop_size=10,
                 bbox_detector=[det, 0], wildcard="", cycle=a.face_cycle)
        img = [fd, 0]

    # 手部修复：同一套 Detailer，换检测器和更低的阈值
    if a.hand:
        hdet = add("UltralyticsDetectorProvider", model_name="bbox/" + a.hand_model)
        hd = add("FaceDetailer",
                 image=img, model=model, clip=clip, vae=vae,
                 guide_size=a.hand_guide, guide_size_for=True, max_size=1024,
                 seed=a.seed, steps=a.hand_steps, cfg=a.cfg,
                 sampler_name=a.sampler, scheduler=a.scheduler,
                 positive=[pos, 0], negative=[neg, 0],
                 denoise=a.hand_denoise, feather=5, noise_mask=True, force_inpaint=True,
                 bbox_threshold=0.4, bbox_dilation=20, bbox_crop_factor=3.0,
                 sam_detection_hint="center-1", sam_dilation=0, sam_threshold=0.93,
                 sam_bbox_expansion=0, sam_mask_hint_threshold=0.7,
                 sam_mask_hint_use_negative="False", drop_size=10,
                 bbox_detector=[hdet, 0], wildcard="", cycle=1)
        img = [hd, 0]

    # 超分 + 收到目标长边
    if a.upscale and not a.no_upscale:
        up_loader = add("UpscaleModelLoader", model_name=a.upscale_model)
        up_img = add("ImageUpscaleWithModel", upscale_model=[up_loader, 0], image=img)
        # 按底图宽高比算目标尺寸
        ratio = a.width / float(a.height)
        if ratio >= 1:
            out_w, out_h = a.long_side, int(round(a.long_side / ratio))
        else:
            out_w, out_h = int(round(a.long_side * ratio)), a.long_side
        out_w -= out_w % 2
        out_h -= out_h % 2
        # 缩放算法很关键：lanczos 会把超分出来的锐边再锐一次，肉感画面直接出锯齿。
        # 默认 bicubic（平滑、不额外锐化），要复古锐利感才手动传 lanczos。
        img = [add("ImageScale", image=[up_img, 0], upscale_method=a.scale_method,
                   width=out_w, height=out_h, crop="disabled"), 0]

    save = add("SaveImage", images=img, filename_prefix=check_style_tag(a.tag, a.check_style))
    return g, save


def run(a):
    graph, save_id = build_graph(a)
    if time.monotonic() >= a.deadline:
        raise RuntimeError("准备耗时超出限制，尚未提交绘图任务。")
    client = "draw-hq2-%d" % random.randint(1000, 9999)
    submitted = time.time_ns() // 1_000_000
    try:
        r = http_json("/prompt", prompt_payload(graph, client, a.check_style))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "ignore")
        raise SystemExit("提交失败 %s: %s" % (e.code, body[:800]))
    except urllib.error.URLError as e:
        raise SystemExit("连不上 ComfyUI（%s）：%s" % (SERVER, e))

    if r.get("node_errors"):
        raise SystemExit("节点校验失败：%s" % json.dumps(r["node_errors"], ensure_ascii=False)[:800])
    pid = r.get("prompt_id")
    if not pid:
        raise SystemExit("没拿到 prompt_id：%s" % json.dumps(r, ensure_ascii=False)[:400])

    images, status = wait_for_images(http_json, pid, [save_id], a.deadline)

    os.makedirs(a.out_dir, exist_ok=True)
    saved = []
    for im in images:
        q = urllib.parse.urlencode({
            "filename": im.get("filename", ""),
            "subfolder": im.get("subfolder", ""),
            "type": im.get("type", "output"),
        })
        with urllib.request.urlopen(SERVER + "/view?" + q, timeout=120) as resp:
            data = resp.read()
        base = os.path.basename(im.get("filename", "out.png"))
        dest = os.path.join(a.out_dir, base if not os.path.exists(os.path.join(a.out_dir, base))
                            else "%s-%d%s" % (os.path.splitext(base)[0], int(time.time()) % 100000,
                                              os.path.splitext(base)[1]))
        with open(dest, "wb") as f:
            f.write(data)
        # 2026-12-01：把生成参数写进 PNG 文本块，自检才能判断「hires 有没有缩水」
        # （锯齿是分辨率相关的阶梯，纯像素统计测不出来，只能靠参数兜底）
        try:
            from PIL import Image as _PLImage, PngImagePlugin
            lora_desc = ",".join(
                '%s:%s' % (n["inputs"]["lora_name"], n["inputs"]["strength_model"])
                for n in graph.values() if n["class_type"] == "LoraLoader")
            with _PLImage.open(dest) as _im0:
                _img0 = _im0.copy()
                _old_text = dict(getattr(_im0, "text", None) or {})
            info = PngImagePlugin.PngInfo()
            for _k, _v in _old_text.items():      # 先留住 ComfyUI 的 prompt/workflow，别覆盖
                info.add_text(str(_k), str(_v))
            info.add_text("dsh_engine", "hq2")
            info.add_text("dsh_steps", str(a.steps))
            info.add_text("dsh_base_size", "%dx%d" % (a.width, a.height))
            info.add_text("dsh_hires", "none" if a.no_hires else
                          "%s:%s:%s" % (a.hires_scale, a.hires_denoise, a.hires_steps))
            info.add_text("dsh_upscale", "none" if (a.no_upscale or not a.upscale) else str(a.upscale_model))
            info.add_text("dsh_seed", str(a.seed))
            info.add_text("dsh_loras", lora_desc)
            _img0.save(dest, pnginfo=info, compress_level=2)   # 内存里的副本写回，避开 Windows 文件锁
        except Exception as _e:
            print("元数据写入失败（不影响出图）：%s" % _e, file=sys.stderr)
        saved.append((dest, len(data)))

    meta = {
        "seed": a.seed, "size": "%dx%d" % (a.width, a.height),
        "sampler": a.sampler, "scheduler": a.scheduler, "steps": a.steps, "cfg": a.cfg,
        "hires": None if a.no_hires else "%sx/denoise %s/%s steps" % (a.hires_scale, a.hires_denoise, a.hires_steps),
        "face": None if (a.no_face or not getattr(a, "face", False)) else "guide %d / denoise %s / cycle %d" % (a.face_guide, a.face_denoise, a.face_cycle),
        "hand": ("guide %d / denoise %s" % (a.hand_guide, a.hand_denoise)) if a.hand else None,
        "upscale": None if (a.no_upscale or not a.upscale) else a.upscale_model,
    }
    dest = saved[-1][0]
    timing = history_timing(status, submitted)
    started = time.monotonic()
    result = fish_score(dest, a.check_style) if a.check else None
    if a.check:
        timing["checkMs"] = round((time.monotonic() - started) * 1000)
    score, details = result if result else (None, {})
    issues = details.get("issues") or []
    if a.check and score is None:
        issues.append("未取得技术评分")
    return {
        "path": dest, "files": [d for d, _ in saved],
        "seed": a.seed, "size": image_size(dest),
        "base_size": [a.width, a.height], "check": score, "issues": issues,
        "check_report": details if result else None,
        "passed": score >= PASS_SCORE if score is not None else None,
        "engine": "hq2", "meta": meta, "timing": timing,
        "loras": [f'{node["inputs"]["lora_name"]}:{node["inputs"]["strength_model"]}'
                  for node in graph.values() if node["class_type"] == "LoraLoader"],
    }


def main():
    ap = argparse.ArgumentParser(description="定稿版出图链路（两段 hires + FaceDetailer + 超分）")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--negative", help="覆盖默认负面词")
    ap.add_argument("--extra-negative", help="追加到默认负面词")
    ap.add_argument("--no-extra-ears", action="store_true",
                    help="压制多耳（她自己写实化时人耳和鲸鳍耳会同时出现）；挂大肥鱼 LoRA 时自动开")
    ap.add_argument("--seed", type=int, default=-1)
    ap.add_argument("--size", default="896x1216")
    ap.add_argument("--ckpt", help="SDXL 底模名，默认 waiIllustriousSDXL_v170")
    ap.add_argument("--loras", help="逗号分隔的名字或名字:权重，已调校的 LoRA 可省略权重")
    ap.add_argument("--allow-mismatch", action="store_true", help="底座不匹配也强行放行（默认拦下）")
    ap.add_argument("--lora-default-weight", type=float, default=1.0, help=argparse.SUPPRESS)
    ap.add_argument("--quality", choices=("auto", "on", "cel", "off"), default="off",
                    help="默认 off，on 加光辉细节 LoRA（0.9），cel 用平涂档（0.55），auto 仅在没有已调校角色时挂。手填同款优先")
    # 2026-12-02 实测换默认：euler_ancestral + normal 两个 seed 都赢
    # （93.4/93.8 对 86.1/89.2），发丝分明、双眼不被刘海遮、构图更完整
    ap.add_argument("--sampler", default="euler_ancestral")
    ap.add_argument("--scheduler", default="normal")
    ap.add_argument("--steps", type=int, default=20)   # 2026-12-02 主人锁死：20 步实测与 36 步同分
    ap.add_argument("--cfg", type=float, default=5.0)

    ap.add_argument("--freeu", action="store_true", help="开 FreeU_V2 纹理增强（v170 上默认关，会觉得画面更干净）")
    ap.add_argument("--no-freeu", action="store_true", help="兼容旧参数，空操作")
    ap.add_argument("--freeu-b1", type=float, default=1.3)
    ap.add_argument("--freeu-b2", type=float, default=1.4)
    ap.add_argument("--freeu-s1", type=float, default=0.9)
    ap.add_argument("--freeu-s2", type=float, default=0.2)

    ap.add_argument("--no-hires", action="store_true")
    ap.add_argument("--no-makeup", action="store_true",
                    help="不补妆容（默认人像会自动补；要素颜/裸妆写在提示词里）")
    ap.add_argument("--hires", metavar="缩放:denoise:步数", help="一次指定二次采样的三个参数")
    ap.add_argument("--hires-scale", type=float, default=1.68)
    ap.add_argument("--hires-denoise", type=float, default=0.55)   # 2026-12-02 主人锁死：0.55 细节最多
    ap.add_argument("--hires-steps", type=int, default=26)
    ap.add_argument("--hires-cfg", type=float, default=5.5)

    ap.add_argument("--face", action="store_true",
                    help="开 FaceDetailer 修脸（2026-12-02 实测与不开同分，默认关；只在脸占比大又糊时才开）")
    ap.add_argument("--no-face", action="store_true", help="兼容旧命令，已是默认行为")
    ap.add_argument("--face-model", default="face_yolov8m.pt")
    ap.add_argument("--face-guide", type=int, default=640)
    ap.add_argument("--face-denoise", type=float, default=0.4)
    ap.add_argument("--face-steps", type=int, default=22)
    ap.add_argument("--face-cycle", type=int, default=1)

    ap.add_argument("--hand", action="store_true", help="额外挂手部修复")
    ap.add_argument("--hand-model", default="hand_yolov8n.pt")
    ap.add_argument("--hand-guide", type=int, default=512)
    ap.add_argument("--hand-denoise", type=float, default=0.5)
    ap.add_argument("--hand-steps", type=int, default=20)

    ap.add_argument("--upscale", action="store_true",
                    help="开启 4x 超分（默认关：超分给二次元边缘加光晕锯齿）")
    ap.add_argument("--no-upscale", action="store_true", help="兼容旧参数，默认即不超分")
    ap.add_argument("--upscale-model", default="4x_fatal_Anime_500000_G.pth")
    # lanczos 对超分图会二次锐化、把软边切成锯齿；写实/肉感画面用 bicubic 或 area 更干净
    ap.add_argument("--scale-method", default="bicubic",
                    choices=["lanczos", "bicubic", "bilinear", "area", "nearest-exact"])
    ap.add_argument("--long-side", type=int, default=MAX_SIDE)

    ap.add_argument("--out-dir", default=DEFAULT_OUT)
    ap.add_argument("--tag", default="hq2")
    ap.add_argument("--timeout", type=int, help="含重试的绘图等待上限（秒）")
    ap.add_argument("--json", dest="json_out", action="store_true",
                    help="机器可读输出（给 MCP 用）：path/seed/size/check/tries/issues")
    ap.add_argument("--preview", action="store_true", help="配合 --json，附带 base64 JPEG 预览")
    ap.add_argument("--check", action="store_true",
                    help="出图后自动技术自检，低于 %d 分换 seed 重画，仍不过关就删除成图" % PASS_SCORE)
    ap.add_argument("--keep-failed", action="store_true",
                    help="自检不合格也保留成图（默认删除，避免废图流出去）")
    ap.add_argument("--check-style", choices=("auto", *CHECK_STYLES), default="auto")
    ap.add_argument("--retry", type=int, default=3, help="含首张的总尝试次数（默认 3）")
    ap.add_argument("--retry-on-quality-failure", action="store_true", help="允许固定种子首张技术分不足时换种子")
    ap.add_argument("--preserve-prompt", action="store_true", help="技术重试不追加修正词")
    ap.add_argument("--character-identity", action="store_true", help="按单人角色卡补缺失的外观词，不补原服装")
    ap.add_argument("--remove-outfit", action="store_true", help="已核实成年、明确全裸的单人插画，按卡排除原服装")

    a = ap.parse_args()
    if a.timeout is None:
        a.timeout = 600 if a.no_hires else 655
    a.deadline = time.monotonic() + a.timeout
    a.check_style = resolve_style(a.prompt, a.check_style)
    a.width, a.height = parse_size(a.size)
    if not 64 <= a.long_side <= MAX_SIDE:
        ap.error("--long-side 必须在 64–%d 像素之间" % MAX_SIDE)
    if a.hires is not None:
        a.hires_scale, a.hires_denoise, a.hires_steps = _parse_hires(
            a.hires, (a.hires_scale, a.hires_denoise, a.hires_steps))
    defaults = illustration_negative(a.prompt, NEG_BASE) if a.negative is None else a.negative
    a.negative = ", ".join(filter(None, (defaults, a.extra_negative)))
    # 她自己出镜就压多耳：人耳＋鲸鳍耳同时出现是最高发的废图缺陷（2026-11-28）
    probe = ((a.prompt or "") + ", " + a.negative).casefold()
    fish_self = ("deepseekchan" in (a.loras or "").casefold()
                 or re.search(r"whale[-_ ]?(fin|tail|ears?)", probe) is not None)
    if a.no_extra_ears or fish_self:
        a.negative = ", ".join(filter(None, (a.negative, NEG_EXTRA_EARS)))
    # 剥掉压制色情的私处负词
    a.negative = strip_genital_neg(a.negative)
    a.out_dir = os.path.abspath(a.out_dir)
    scores, timings = [], []
    retry_prompt = RetryPrompt(a.prompt, "illustrious", a.check_style, locked=a.preserve_prompt)
    for attempt, tries, a.seed in draw_seeds(a):
        attempt_started = time.monotonic()
        try:
            result = run(a)
        except RuntimeError as e:
            raise SystemExit(str(e))
        scores.append(result.get("check"))
        timings.append(result.pop("timing", {}))
        result.update(tries=attempt, scores=scores, timings=timings, **retry_prompt.receipt())
        if not a.check or result["passed"] or result["check"] is None:
            break
        if attempt < tries:
            if not retry_fits(a.deadline, attempt_started):
                result["issues"].append("按本次耗时估算，剩余时间不足以重画。")
                break
            a.prompt = retry_prompt.next_prompt(result["check"], result.get("check_report"))
            # 2026-12-05：这张自己没达标就先清掉它自己的文件再换 seed。
            # 以前只删最后一张，中间被替换掉的废图全留在 refs/out 里，随手挑就可能发出去。
            removed = cleanup_candidates(result.get("files") or [result["path"]], a.keep_failed)
            if removed:
                result["deleted"] = True
                print("已删除本张不合格成图：%s"
                      % ", ".join(os.path.basename(p) for p in removed), file=sys.stderr)
            print("技术分 %.1f，换 seed 重画" % result["check"], file=sys.stderr)

    failed = a.check and not result["passed"]
    if failed:
        result["passed"] = False
        print("技术自检失败（%.1f < %.0f），不发"
              % (result["check"] if result["check"] is not None else 0.0, PASS_SCORE),
              file=sys.stderr)
        if not a.keep_failed:
            removed = cleanup_candidates(result.get("files") or [result["path"]], False)
            if removed:
                result["deleted"] = True
                print("已删除不合格成图：%s" % ", ".join(removed), file=sys.stderr)
    if a.json_out:
        if a.preview and not failed:
            result["preview"] = image_preview(result["path"])
        print(json.dumps(result, ensure_ascii=False))
    else:
        print("PATH=" + result["path"])
        print("META=" + json.dumps(result["meta"], ensure_ascii=False))
        if a.check:
            print("CHECK=%s SIZE=%dx%d TRIES=%d" % (result["check"], *result["size"], attempt))
            for issue in result["issues"]:
                print("  - " + issue, file=sys.stderr)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()

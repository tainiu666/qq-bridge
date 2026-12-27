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
import draw_selection
import json
import math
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
    cleanup_candidates, fish_score, r18_prompt_boost,
    image_preview,
    guard_lora_base, lora_base, lora_prompt, lora_tuning, prompt_payload, resolve, resolve_ckpt,
    resolve_lora_layers, draw_lease, _reconcile_for_submit,
)
from draw_jobs import append_job, new_job_id, now_ms as jobs_now_ms, update_job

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
    _pos_text = r18_prompt_boost(_pos_text, "illustrious")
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
    timing = {}
    _reconcile_for_submit(SERVER, timing)
    reconciled = timing.get("reconciled") or []
    with draw_lease("hq2", max(0.0, a.deadline - time.monotonic()), timing=timing,
                    deadline=a.deadline):
        graph, save_id = build_graph(a)
        import draw_batch
        seeds = getattr(a, "batch_seeds", None)
        save_ids = draw_batch.expand(graph, save_id, seeds) if seeds else [save_id]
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

        job_id = new_job_id()
        job_written = False
        try:
            job_written = bool(append_job({
                "id": job_id, "prompt_id": pid, "pid": os.getpid(), "at": jobs_now_ms(),
                "engine": "hq2", "base": "illustrious",
                "out_dir": os.path.abspath(a.out_dir), "save_ids": save_ids, "seeds": seeds,
                "status": "submitted", "seed": a.seed, "draft": getattr(a, "is_draft", False),
            }))
        except Exception as _je:
            print("[台账] 写入失败（不影响出图）：%s" % _je, file=sys.stderr)
        timing["job_id"] = job_id
        timing["prompt_id"] = pid
        try:
            warm = None
            if seeds or getattr(a, "visual_target", None) or getattr(a, "is_draft", False):
                from draw_residency import reuse_plan
                timing["reuse"] = reuse_plan(SERVER, graph, timeout=.5)
                warm = draw_batch.warm_cpu(timing["reuse"])
            images, status = wait_for_images(http_json, pid, save_ids, a.deadline, **({"strict_batch": True} if seeds else {}))
            if warm:
                warm.join(timeout=max(0, a.deadline-time.monotonic()))
            os.makedirs(a.out_dir, exist_ok=True)
            saved = []
            for index, im in enumerate(images):
                from draw_jobs import download_image
                dest = download_image(SERVER, im, a.out_dir, timeout=min(120, max(1, a.deadline-time.monotonic())))
                byte_count = os.path.getsize(dest)
                # 2026-12-01：把生成参数写进 PNG 文本块，自检才能判断「hires 有没有缩水」
                # （锯齿是分辨率相关的阶梯，纯像素统计测不出来，只能靠参数兜底）
                # 草稿随后会被清理，不花时间整张重编码；最终图写入时保留 ICC/EXIF/DPI。
                if not getattr(a, "is_draft", False):
                    try:
                        from draw_metadata import stamp_png as _stamp_png
                        lora_desc = ",".join(
                            '%s:%s' % (n["inputs"]["lora_name"], n["inputs"]["strength_model"])
                            for n in graph.values() if n["class_type"] == "LoraLoader")
                        _stamp_png(dest, {
                            "dsh_engine": "hq2",
                            "dsh_steps": str(a.steps),
                            "dsh_base_size": "%dx%d" % (a.width, a.height),
                            "dsh_hires": "none" if a.no_hires else
                                         "%s:%s:%s" % (a.hires_scale, a.hires_denoise, a.hires_steps),
                            "dsh_upscale": "none" if (a.no_upscale or not a.upscale) else str(a.upscale_model),
                            "dsh_seed": str(seeds[index] if seeds else a.seed),
                            "dsh_loras": lora_desc,
                        })
                    except Exception as _e:
                        print("元数据写入失败（不影响出图）：%s" % _e, file=sys.stderr)
                saved.append((dest, byte_count))
        except BaseException as _e:
            msg = str(_e) or _e.__class__.__name__
            from draw_jobs import classify_job_error
            st_draw = classify_job_error(_e)
            if job_written:
                try:
                    update_job(job_id, status=st_draw, finished_at=jobs_now_ms(), error=msg[:300])
                except Exception:
                    pass
            raise
        if job_written:
            try:
                update_job(job_id, status="done",
                           files=[os.path.abspath(d) for d, _ in saved],
                           finished_at=jobs_now_ms(), error=None)
            except Exception as _je:
                print("[台账] 更新失败（不影响出图）：%s" % _je, file=sys.stderr)

        meta = {
            "seed": a.seed, "size": "%dx%d" % (a.width, a.height),
            "sampler": a.sampler, "scheduler": a.scheduler, "steps": a.steps, "cfg": a.cfg,
            "hires": None if a.no_hires else "%sx/denoise %s/%s steps" % (a.hires_scale, a.hires_denoise, a.hires_steps),
            "face": None if (a.no_face or not getattr(a, "face", False)) else "guide %d / denoise %s / cycle %d" % (a.face_guide, a.face_denoise, a.face_cycle),
            "hand": ("guide %d / denoise %s" % (a.hand_guide, a.hand_denoise)) if a.hand else None,
            "upscale": None if (a.no_upscale or not a.upscale) else a.upscale_model,
        }
        dest = saved[-1][0]
        timing.update(history_timing(status, submitted))
        timing.setdefault("lease_wait_ms", 0)
        timing["job_id"] = job_id
        timing["prompt_id"] = pid
        timing["reconciled"] = reconciled
        if seeds:
            return dict(files=[item[0] for item in saved], timing=timing)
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
            "job_id": job_id, "prompt_id": pid,
            "lease_wait_ms": timing.get("lease_wait_ms", 0),
            "reconciled": reconciled,
            "loras": [f'{node["inputs"]["lora_name"]}:{node["inputs"]["strength_model"]}'
                      for node in graph.values() if node["class_type"] == "LoraLoader"],
        }


DRAFT_MAX_VARIANTS = 6
DRAFT_RESTORE_ATTRS = ("no_hires", "steps", "face", "hand", "upscale", "no_upscale", "tag", "deadline", "check", "seed")
MAX_DRAFT_SEED = 2 ** 31 - 1


def _valid_draft_score(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (tuple, list)):
        if not value:
            return None
        return _valid_draft_score(value[0])
    if isinstance(value, dict):
        if "score" not in value:
            return None
        return _valid_draft_score(value.get("score"))
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num < 0:
        return None
    return num


def pick_best_draft(variants):
    """纯函数：从 [{seed, score}] 选最高有效分；分数缺失/异常/并列按顺序回退。"""
    entries = []
    for item in variants or []:
        if isinstance(item, dict):
            seed, score = item.get("seed"), item.get("score")
        elif isinstance(item, (tuple, list)) and item:
            seed = item[0]
            score = item[1] if len(item) > 1 else None
        else:
            continue
        entries.append((seed, score))
    if not entries:
        return {"seed": None, "index": -1, "score": None}
    best_idx = 0
    best_score = None
    for idx, (_seed, raw) in enumerate(entries):
        score = _valid_draft_score(raw)
        if score is None:
            continue
        if best_score is None or score > best_score:
            best_idx, best_score = idx, score
    return {"seed": entries[best_idx][0], "index": best_idx,
            "score": _valid_draft_score(entries[best_idx][1])}


def draft_seeds_for(seed, count, rng=None):
    """纯函数：固定 seed>=0 第一张用该 seed，其余用邻近 seed；随机 seed 用不重复随机数。"""
    count = max(0, int(count or 0))
    if not count:
        return []
    rnd = rng or random
    try:
        fixed = seed is not None and int(seed) >= 0
    except (TypeError, ValueError):
        fixed = False
    if fixed:
        first = int(seed)
        out = [first]
        step = 1
        while len(out) < count:
            cand = first + step
            if cand > MAX_DRAFT_SEED:
                cand = 1 + ((cand - 1) % MAX_DRAFT_SEED)
            if cand not in out:
                out.append(cand)
            step += 1
        return out
    out = []
    guard = 0
    while len(out) < count and guard < count * 50 + 50:
        guard += 1
        cand = rnd.randint(1, MAX_DRAFT_SEED)
        if cand not in out:
            out.append(cand)
    return out


def draft_time_ok(remaining_s, elapsed_s):
    """还有没有余量继续试稿/给正式图留时间：剩余要大于上次试稿耗时*2（至少 5 秒）。"""
    try:
        remaining = float(remaining_s)
        elapsed = max(0.0, float(elapsed_s))
    except (TypeError, ValueError):
        return False
    return remaining > max(5.0, elapsed * 2.0)


def _prepare_prompt_variants(a, prompts, run_fn=None, score_fn=None, cleanup_fn=None, rng=None, clock=None, log=None):
    """A/B prompt drafts with the same seed: choose the best prompt and keep it for final render."""
    orig_seed = getattr(a, "seed", None)
    orig_prompt = getattr(a, "prompt", prompts[0])
    runner = run_fn or run
    scorer = score_fn or fish_score
    cleaner = cleanup_fn or cleanup_candidates
    now = clock or time.monotonic
    say = log or (lambda msg: print(msg, file=sys.stderr))
    saved = {name: getattr(a, name) for name in DRAFT_RESTORE_ATTRS if hasattr(a, name)}
    orig_deadline = saved.get("deadline")
    if orig_deadline is None:
        try:
            orig_deadline = now() + float(getattr(a, "timeout", 600) or 600)
        except (TypeError, ValueError):
            orig_deadline = now() + 600.0
    try:
        seed0 = int(orig_seed) if orig_seed is not None and int(orig_seed) >= 0 else (rng or random).randint(1, MAX_DRAFT_SEED)
    except (TypeError, ValueError):
        seed0 = (rng or random).randint(1, MAX_DRAFT_SEED)
    variants = []
    draft_files = []
    sheet = None
    try:
        a.is_draft = True
        a.no_hires = True
        try:
            a.steps = min(int(saved.get("steps", 12) or 12), getattr(a, "draft_steps", 12))
        except (TypeError, ValueError):
            a.steps = 12
        a.face = False
        a.hand = False
        a.upscale = False
        a.no_upscale = True
        base_tag = saved.get("tag") or "hq2"
        a.tag = str(base_tag) if str(base_tag).endswith("_draft") else str(base_tag) + "_draft"
        a.check = True
        for idx, prompt_text in enumerate(prompts):
            remaining = float(orig_deadline) - float(now())
            if remaining <= 0:
                break
            if idx > 0 and remaining <= 5.0:
                say("[提示词试稿] 时间预算不足，减少候选数：已跑 %d/%d" % (len(variants), len(prompts)))
                break
            a.seed = seed0
            a.prompt = prompt_text
            a.deadline = min(float(orig_deadline), float(now()) + max(8.0, remaining * 0.4))
            started = now()
            try:
                res = runner(a)
            except (Exception, SystemExit) as exc:
                msg = str(exc) or exc.__class__.__name__
                say("[提示词试稿 %d/%d] 失败（%s）" % (idx + 1, len(prompts), msg[:160]))
                if run_fn is None:
                    from draw_jobs import classify_job_error
                    if classify_job_error(exc) == "timeout" or "没拿到 prompt_id" in msg:
                        raise SystemExit("试稿回执未确认，请先对账，未继续提交：" + msg[:260])
                variants.append({"seed": seed0, "prompt_index": idx, "prompt": prompt_text, "score": None, "path": None})
                if float(now()) >= float(orig_deadline):
                    break
                continue
            path = res.get("path") if isinstance(res, dict) else None
            files = res.get("files") or ([path] if path else []) if isinstance(res, dict) else []
            for p in files:
                if p and p not in draft_files:
                    draft_files.append(p)
            score = res.get("check") if isinstance(res, dict) else None
            if score is None and path:
                try:
                    score = scorer(path, getattr(a, "check_style", None))
                except Exception:
                    score = None
            valid = _valid_draft_score(score)
            item = {"seed": seed0, "prompt_index": idx, "prompt": prompt_text, "score": valid, "path": path}
            if path and valid is not None and getattr(a, "multidimensional", False):
                try:
                    item["review"] = draw_selection.evaluate(path, valid, a)
                except Exception as exc:
                    item["error"] = str(exc)[:160]
            variants.append(item)
            say("[提示词试稿 %d/%d] score=%s" % (idx + 1, len(prompts), ("%.1f" % valid) if valid is not None else "缺失"))
        if getattr(a, "draft_only", False):
            from draft_sheet import make_sheet
            eligible = [v for v in variants if v.get("path") and "review" in v and not v["review"]["reject"]]
            for item in eligible:
                hands = item["review"].get("hands", {})
                item["handBoxes"] = hands.get("boxes") or hands.get("wrist_crops", [])
            if eligible:
                sheet = dict(path=str(make_sheet(eligible, a.out_dir)),
                             seeds={chr(65+i): v["seed"] for i, v in enumerate(eligible)},
                             prompts={chr(65+i): v.get("prompt_index") for i, v in enumerate(eligible)})
                sheet["hand_colors"] = {chr(65+i): colors for i, v in enumerate(eligible)
                    if (colors := v["review"].get("hands", {}).get("center_colors"))}
    finally:
        a.is_draft = False
        a.prompt = orig_prompt
        for name in DRAFT_RESTORE_ATTRS:
            if name in saved:
                setattr(a, name, saved[name])
            else:
                try:
                    delattr(a, name)
                except Exception:
                    pass
        if draft_files:
            try:
                removed = cleaner(draft_files, False)
            except Exception as exc:
                say("[试稿] 清理异常：%s" % exc)
                removed = []
            say("[试稿] 已清理 %d 张试稿文件" % (len(removed or [])))
    reviewed = [v for v in variants if "review" in v]
    best = None
    if reviewed:
        # Use unique temporary seeds so ordered() can return stable indices.
        temp = []
        for i, v in enumerate(variants):
            if "review" not in v:
                continue
            rv = dict(v["review"])
            rv["seed"] = i
            temp.append({"seed": i, "review": rv})
        ranked_idx = draw_selection.ordered(temp) if temp else []
        if ranked_idx:
            best = variants[ranked_idx[0]]
    if best is None:
        scored = [v for v in variants if v.get("score") is not None]
        best = max(scored, key=lambda v: v["score"]) if scored else (variants[0] if variants else None)
    if best:
        a.seed = best["seed"]
        a.prompt = best["prompt"]
        info = {"variants": len(variants), "chosen_seed": best["seed"],
                "chosen_prompt_index": best["prompt_index"],
                "scores": [_valid_draft_score(v.get("score")) for v in variants],
                "prompt_variants": len(prompts)}
    else:
        info = {"variants": len(variants), "chosen_seed": orig_seed, "scores": [], "prompt_variants": len(prompts)}
    if sheet:
        info["sheet"] = sheet
    if reviewed:
        info.update(reviews=[v["review"] for v in reviewed], all_rejected=False)
    errors = [v["error"] for v in variants if "error" in v]
    if errors:
        info["errors"] = errors
    return info


def prepare_drafts(a, run_fn=None, score_fn=None, cleanup_fn=None, rng=None, clock=None, log=None):
    """按种子评估试稿，回执不确定时停止提交，结束时恢复参数并清理本地试稿。"""
    requested = int(getattr(a, "draft_variants", 1) or 1)
    orig_seed = getattr(a, "seed", None)
    info = {"variants": 0, "chosen_seed": orig_seed, "scores": []}
    alt_prompts = [p for p in (getattr(a, "alt_prompts", None) or []) if isinstance(p, str) and p.strip()]
    prompts = [getattr(a, "prompt", "")] + alt_prompts
    if len(prompts) > 1 and not getattr(a, "dry_run", False):
        return _prepare_prompt_variants(a, prompts, run_fn=run_fn, score_fn=score_fn,
                                        cleanup_fn=cleanup_fn, rng=rng, clock=clock, log=log)
    if requested <= 1 or getattr(a, "dry_run", False):
        return info
    runner = run_fn or run
    scorer = score_fn or fish_score
    cleaner = cleanup_fn or cleanup_candidates
    now = clock or time.monotonic
    say = log or (lambda msg: print(msg, file=sys.stderr))
    saved = {name: getattr(a, name) for name in DRAFT_RESTORE_ATTRS if hasattr(a, name)}
    orig_deadline = saved.get("deadline")
    if orig_deadline is None:
        try:
            orig_deadline = now() + float(getattr(a, "timeout", 600) or 600)
        except (TypeError, ValueError):
            orig_deadline = now() + 600.0
    configured = min(requested, DRAFT_MAX_VARIANTS)
    if getattr(a, "auto_budget", False):
        configured = min(configured, draw_selection.budget(a, SERVER))
        if configured < 2:
            return dict(info, budget=configured)
    seeds = draft_seeds_for(orig_seed, configured, rng)
    variants = []
    draft_files = []
    sheet = None
    last_elapsed = None
    try:
        a.is_draft = True
        a.no_hires = True
        try:
            a.steps = min(int(saved.get("steps", 12) or 12), getattr(a, "draft_steps", 12))
        except (TypeError, ValueError):
            a.steps = 12
        a.face = False
        a.hand = False
        a.upscale = False
        a.no_upscale = True
        base_tag = saved.get("tag") or "hq2"
        a.tag = str(base_tag) if str(base_tag).endswith("_draft") else str(base_tag) + "_draft"
        a.check = True
        batch = None
        if run_fn is None and len(seeds) > 1 and not getattr(a, "serial_drafts", False) and orig_deadline-now() > 5:
            from copy import copy
            job = copy(a)
            job.seed, job.batch_seeds = seeds[0], seeds
            if not getattr(a, "draft_only", False):
                job.deadline = now() + (orig_deadline-now()) * .70
            try:
                batch = runner(job)
            except Exception as exc:
                raise SystemExit("批量试稿中断，先核对任务台账，未提交定稿：" + str(exc)) from exc
            draft_files.extend(batch["files"])
            if len(set(draft_files)) != len(seeds):
                raise SystemExit("试稿文件与种子不匹配")
        for idx, seed in enumerate(seeds):
            remaining = float(orig_deadline) - float(now())
            if not batch and remaining <= 0:
                break
            if not batch and idx == 0 and remaining <= 5.0:
                say("[试稿] 剩余时间 %.1f 秒，跳过试稿直接定稿" % remaining)
                break
            if not batch and idx > 0 and not draft_time_ok(remaining, last_elapsed if last_elapsed is not None else 0.0):
                say("[试稿] 时间预算不足，减少试稿数：已跑 %d/%d" % (len(variants), configured))
                break
            a.seed = seed
            a.deadline = min(float(orig_deadline), float(now()) + max(8.0, remaining * 0.35))
            started = now()
            try:
                res = {"path": draft_files[idx]} if batch else runner(a)
            except (Exception, SystemExit) as exc:
                elapsed = max(0.0, float(now()) - float(started))
                last_elapsed = elapsed
                msg = str(exc) or exc.__class__.__name__
                say("[试稿 %d/%d] seed=%s 失败（%s），按缺失分回退" % (idx + 1, configured, seed, msg[:160]))
                if run_fn is None:
                    from draw_jobs import classify_job_error
                    if classify_job_error(exc) == "timeout" or "没拿到 prompt_id" in msg:
                        raise SystemExit("试稿回执未确认，请先对账，未继续提交：" + msg[:260])
                variants.append({"seed": seed, "score": None, "path": None})
                if float(now()) >= float(orig_deadline) or "超时" in msg or "timeout" in msg.casefold():
                    break
                continue
            path = res.get("path") if isinstance(res, dict) else None
            files = []
            if isinstance(res, dict):
                files = res.get("files") or ([path] if path else [])
            for p in files:
                if p and p not in draft_files:
                    draft_files.append(p)
            score = res.get("check") if isinstance(res, dict) else None
            if score is None and path:
                try:
                    score = scorer(path, getattr(a, "check_style", None))
                except Exception as exc:
                    say("[试稿 %d/%d] seed=%s 评分异常：%s" % (idx + 1, configured, seed, str(exc)[:120]))
                    score = None
            valid = _valid_draft_score(score)
            item = {"seed": seed, "score": valid, "path": path}
            if path and valid is not None and getattr(a, "multidimensional", False):
                try:
                    item["review"] = draw_selection.evaluate(path, valid, a)
                except Exception as exc:
                    item["error"] = str(exc)[:160]
                    say("多维评估失败，回退技术分：" + item["error"])
            variants.append(item)
            say("[试稿 %d/%d] seed=%s score=%s" % (idx + 1, configured, seed,
                                                    ("%.1f" % valid) if valid is not None else "缺失"))
            elapsed = max(0.0, float(now()) - float(started))
            last_elapsed = elapsed
            if not batch and len(variants) < len(seeds):
                remaining = float(orig_deadline) - float(now())
                if not draft_time_ok(remaining, elapsed):
                    say("[试稿] 时间预算不足，减少试稿数：已跑 %d/%d" % (len(variants), configured))
                    break
        if getattr(a, "draft_only", False):
            from draft_sheet import make_sheet
            eligible = [v for v in variants if v.get("path") and "review" in v
                        and not v["review"]["reject"]]
            for item in eligible:
                hands = item["review"].get("hands", {})
                item["handBoxes"] = hands.get("boxes") or hands.get("wrist_crops", [])
            if eligible:
                sheet = dict(path=str(make_sheet(eligible, a.out_dir)),
                             seeds={chr(65+i): v["seed"] for i,v in enumerate(eligible)})
                sheet["hand_colors"] = {chr(65+i): colors for i,v in enumerate(eligible)
                    if (colors := v["review"].get("hands", {}).get("center_colors"))}
    finally:
        a.is_draft = False
        for name in DRAFT_RESTORE_ATTRS:
            if name in saved:
                setattr(a, name, saved[name])
            else:
                try:
                    delattr(a, name)
                except Exception:
                    pass
        if draft_files:
            try:
                removed = cleaner(draft_files, False)
            except Exception as exc:
                say("[试稿] 清理异常：%s" % exc)
                removed = []
            say("[试稿] 已清理 %d 张试稿文件" % (len(removed or [])))
    best = pick_best_draft(variants)
    reviewed = [v["review"] for v in variants if "review" in v]
    ranked = draw_selection.ordered(variants) if reviewed else []
    if ranked:
        best = {"seed": ranked[0]}
    if variants and best.get("seed") is not None:
        a.seed = best["seed"]
        info = {"variants": len(variants), "chosen_seed": best["seed"],
                "scores": [_valid_draft_score(v.get("score")) for v in variants]}
    else:
        info = {"variants": len(variants), "chosen_seed": orig_seed, "scores": []}
    if batch:
        info["batch"] = batch["timing"]
    if sheet:
        info["sheet"] = sheet
    if reviewed:
        info.update(ranked=ranked, reviews=reviewed, all_rejected=not ranked)
    errors = [v["error"] for v in variants if "error" in v]
    if errors:
        info["errors"] = errors
    return info

def main():
    ap = argparse.ArgumentParser(description="定稿版出图链路（两段 hires + FaceDetailer + 超分）")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--alt-prompt", dest="alt_prompts", action="append", default=[],
                    help="A/B 提示词试稿：与主 prompt 同种子对比后选最优，最多 2 条")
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
    ap.add_argument("--serial-drafts", action="store_true")
    ap.add_argument("--draft-steps", type=int, default=12, choices=(12, 20))
    ap.add_argument("--repair-first", action="store_true")
    ap.add_argument("--draft-variants", type=int, default=1, choices=range(1, 7), metavar="N",
                    help="正式生成前做 N 张低成本试稿并选技术分最高的 seed（1=关闭，范围 1..6）")
    ap.add_argument("--retry-on-quality-failure", action="store_true", help="允许固定种子首张技术分不足时换种子")
    ap.add_argument("--preserve-prompt", action="store_true", help="技术重试不追加修正词")
    ap.add_argument("--character-identity", action="store_true", help="按单人角色卡补缺失的外观词，不补原服装")
    ap.add_argument("--remove-outfit", action="store_true", help="已核实成年、明确全裸的单人插画，按卡排除原服装")

    ap.add_argument("--draft-only", action="store_true", help="仅返回选图拼版，不生成定稿")
    ap.add_argument("--visual-target", default="", help="简短英文画面目标，用于 CLIP 对照")
    ap.add_argument("--finish-strength", type=float, default=0)
    ap.add_argument("--rank-ref", dest="rank_refs", action="append", default=[])
    ap.add_argument("--pose-ref")
    ap.add_argument("--auto-budget", action="store_true")
    ap.add_argument("--repair-regions", help="JSON 像素框列表或 auto")
    ap.set_defaults(multidimensional=True)
    a = ap.parse_args()
    if not 0 <= a.finish_strength <= 1:
        ap.error("增强强度范围 0–1")
    if a.finish_strength or a.visual_target:
        a.check = True
    if a.repair_first:
        a.check = True
    if a.draft_only and (a.draft_variants < 2):
        ap.error("仅试稿需要至少两张候选")
    if len(a.rank_refs) > 4:
        ap.error("最多使用四个角色参考")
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
    a.alt_prompts = [p for p in (getattr(a, "alt_prompts", None) or []) if p.strip()]
    if len(a.alt_prompts) > 2:
        ap.error("--alt-prompt 最多 2 条")
    if a.alt_prompts:
        if a.image or a.controlnet or getattr(a, "spatial", None) or a.edit_mode:
            ap.error("--alt-prompt 仅用于 hq2 文生图")
        if a.draft_variants <= 1:
            a.draft_variants = min(6, 1 + len(a.alt_prompts))
    original_seed = a.seed
    draft_info = None
    if a.draft_variants > 1 and not getattr(a, "dry_run", False):
        try:
            draft_info = prepare_drafts(a)
        except Exception as exc:
            print("[试稿] 异常，跳过试稿：%s" % exc, file=sys.stderr)
            draft_info = None
    if draft_info and draft_info.get("all_rejected"):
        raise SystemExit("试稿均被质检拒绝，未提交定稿：" + json.dumps(draft_info, ensure_ascii=False))
    if a.draft_only:
        if not draft_info or not draft_info.get("sheet"):
            raise SystemExit("无可审片的试稿，未提交定稿")
        import base64
        preview = None
        if a.preview:
            sheet_path = draft_info["sheet"].pop("path")
            try:
                with open(sheet_path, "rb") as f:
                    preview = base64.b64encode(f.read()).decode("ascii")
            finally:
                os.unlink(sheet_path)
        print(json.dumps(dict(draft=draft_info, draft_only=True, preview=preview), ensure_ascii=False))
        return
    scores, timings = [], []
    retry_prompt = RetryPrompt(a.prompt, "illustrious", a.check_style, locked=a.preserve_prompt)
    for attempt, tries, a.seed in draw_selection.attempts(a, original_seed, (draft_info or {}).get("ranked", [])):
        attempt_started = time.monotonic()
        try:
            result = run(a)
        except RuntimeError as e:
            raise SystemExit(str(e))
        priority = (a.repair_first and not a.repair_regions and a.check and not result["passed"]
                    and result.get("check") is not None)
        if (a.repair_regions or priority) and attempt == 1:
            import draw_repair
            from qa import expected_faces
            path = result["path"]
            reason = "未检出可安全局修的区域"
            if priority:
                from repair_priority import plan_repair
                from PIL import Image
                people = expected_faces(path)
                boxes = draw_repair.suggest_regions(path, people=1, defects_only=True) if people == 1 else []
                with Image.open(path) as img:
                    plan = plan_repair(boxes, img.size, a.deadline-time.monotonic(),
                                       people=people, issues=result["issues"])
                regions, reason = plan["regions"], plan["reason"]
            else:
                regions = (draw_repair.suggest_regions(path, people=expected_faces(path) or 1, defects_only=True)
                           if a.repair_regions == "auto" else draw_selection.regions(a.repair_regions, path))
            repair = (draw_repair.repair(path, regions, a.prompt, a.negative, a.seed,
                      a.ckpt, a.out_dir, a.deadline, before_check=result.get("check_report")) if regions else
                      dict(path=path, accepted=False, reason=reason))
            result["repair"] = repair
            if not repair["accepted"] and any(t in repair["reason"] for t in ("修复失败", "超时", "没有产出")):
                result["repair_unconfirmed"] = True
                result["issues"].append("局修未完成，先核对任务台账。")
            if repair["accepted"]:
                fixed = repair["path"]
                checked = fish_score(fixed, a.check_style)
                if checked and checked[0] >= max(PASS_SCORE, result.get("check") or 0):
                    result.update(path=fixed, files=[fixed], check=checked[0], check_report=checked[1],
                                  passed=True, issues=checked[1].get("issues", []))
                else:
                    repair.update(accepted=False, reason="复核技术分未通过", path=path)
        if a.finish_strength and result.get("passed"):
            try:
                from draw_finish import finish
                info = finish(result["path"], strength=a.finish_strength)
                result["finish"] = info
                if info["accepted"]:
                    checked = fish_score(info["path"], a.check_style)
                    if checked and checked[0] >= result["check"]:
                        info["original"] = result["path"]
                        result.update(path=info["path"], files=[info["path"]], check=checked[0],
                                      check_report=checked[1], issues=checked[1].get("issues", []))
                    else:
                        info.update(accepted=False, reason="增强后复核未通过")
            except Exception as exc:
                result["finish"] = dict(accepted=False, reason=str(exc)[:140])
        if (a.visual_target or a.finish_strength or (draft_info and draft_info.get("reviews"))) and a.check and result.get("passed"):
            try:
                review = draw_selection.evaluate(result["path"], result["check"], a)
                result["final_review"] = review
                if review["reject"]:
                    result["passed"] = False
                    result["issues"].extend(review["reasons"])
            except Exception as exc:
                result["issues"].append("多维复核不可用：" + str(exc)[:160])
        scores.append(result.get("check"))
        timings.append(result.pop("timing", {}))
        result.update(tries=attempt, scores=scores, timings=timings, **retry_prompt.receipt())
        if not a.check or result["passed"] or result["check"] is None or a.repair_regions or result.get("repair_unconfirmed"):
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

    if draft_info is not None:
        result["draft"] = draft_info
    failed = a.check and not result["passed"]
    if failed:
        result["passed"] = False
        print("成图复核失败，不发：" + str(result["issues"]),
              file=sys.stderr)
        if not a.keep_failed and not a.repair_regions and not result.get("repair_unconfirmed"):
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

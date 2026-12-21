"""One local SDXL hand correction. Only the detected hand masks may change."""
import argparse
import json
import math
from pathlib import Path
import sys

from PIL import Image, ImageChops, ImageDraw
import comfy_flow as flow
import qa


def overlaps(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def plan(record, size, side):
    width, height = size
    def boxes(key):
        result = []
        for box in record.get(key) or []:
            if (len(box) != 4 or any(type(v) not in (float, int) for v in box)
                    or not (0 <= box[0] < box[2] <= width and 0 <= box[1] < box[3] <= height)):
                raise ValueError("检测框超出图片范围，重新检查原图。")
            result.append(tuple(round(v) for v in box))
        return result
    hands = sorted(boxes("handBoxes"), key=lambda b: b[0]+b[2])
    faces = boxes("faceBoxes")
    if len(hands) not in (1, 2) or not faces:
        raise ValueError("需要一到两个可靠手框和可核对的脸框，不能猜测局部位置。")
    if side not in ("left", "right", "both") or (side != "both" and len(hands) != 2):
        raise ValueError("只有两个独立手框时才能按画面左右选一侧。")
    if side != "both":
        if overlaps(*hands):
            raise ValueError("两个手框重叠，不能只改一侧。")
        hands = [hands[0 if side == "left" else 1]]
    if any(overlaps(a, b) for a in hands for b in faces):
        raise ValueError("手框与脸框相交，停止修手以保留身份。")
    if any(min(x2-x1, y2-y1) < 16 for x1,y1,x2,y2 in hands):
        raise ValueError("手部区域太小，不做局部修复。")
    if sum((x2-x1)*(y2-y1) for x1,y1,x2,y2 in hands) > width*height*.15:
        raise ValueError("手框覆盖过大，请先核对检测。")
    return patch_layout(hands, size)


def patch_layout(hands, size):
    width, height = size
    x1, y1 = min(b[0] for b in hands), min(b[1] for b in hands)
    x2, y2 = max(b[2] for b in hands), max(b[3] for b in hands)
    # Include wrists, cuffs and the shared prop as context, never as repaint targets.
    span = max(x2-x1, y2-y1)
    if span > max(width, height)*.55:
        raise ValueError("两手相距太远，请只选需要修复的一侧。")
    def bounds(a, b, n):
        length = min(n, max(128, round(span*1.4), 2*(b-a)))
        return max(0, min(n-length, (a+b-length)//2)), length
    x, w = bounds(x1, x2, width)
    y, h = bounds(y1, y2, height)
    scale = min(512/min(w,h), 1024/max(w,h))
    return {"boxes": hands, "crop": (x,y,w,h), "sample": (flow._r8(w*scale), flow._r8(h*scale))}


def hand_graph(source, layout, ckpt, layers, prompt, seed, denoise, negative=None):
    g = flow.Graph()
    load = g.add("CheckpointLoaderSimple", ckpt_name=ckpt)
    model, clip, vae = g.out(load), g.out(load, 1), g.out(load, 2)
    for layer in layers:
        lora = g.add("LoraLoader", model=model, clip=clip, **layer)
        model, clip = g.out(lora), g.out(lora, 1)
    base = g.add("LoadImage", image=source)
    x,y,w,h = layout["crop"]
    sw,sh = layout["sample"]
    crop = g.add("ImageCrop", image=g.out(base), x=x, y=y, width=w, height=h)
    large = g.add("ImageScale", image=g.out(crop), width=sw, height=sh, upscale_method="lanczos", crop="disabled")
    mask = g.add("SolidMask", value=0., width=w, height=h)
    for x1,y1,x2,y2 in layout["boxes"]:
        block = g.add("SolidMask", value=1., width=x2-x1, height=y2-y1)
        feather = g.add("FeatherMask", mask=g.out(block), left=5, top=5, right=5, bottom=5)
        mask = g.add("MaskComposite", destination=g.out(mask), source=g.out(feather),
                     x=x1-x, y=y1-y, operation="add")
    encoded = g.add("VAEEncode", pixels=g.out(large), vae=vae)
    masked = g.add("SetLatentNoiseMask", samples=g.out(encoded), mask=g.out(mask))
    pos = g.add("CLIPTextEncode", clip=clip, text=prompt)
    neg = g.add("CLIPTextEncode", clip=clip, text=negative or "extra fingers, fused fingers, distorted hands, duplicate hands, text, watermark")
    ks = g.add("KSampler", model=model, positive=g.out(pos), negative=g.out(neg), latent_image=g.out(masked),
               seed=seed, denoise=denoise, steps=20, cfg=5., sampler_name="euler_ancestral", scheduler="normal")
    new = g.add("VAEDecode", samples=g.out(ks), vae=vae)
    patch = g.add("ImageScale", image=g.out(new), width=w, height=h, upscale_method="lanczos", crop="disabled")
    composite = g.add("ImageCompositeMasked", destination=g.out(base), source=g.out(patch), mask=g.out(mask),
                      x=x, y=y, resize_source=False)
    save = g.add("SaveImage", images=g.out(composite), filename_prefix="flow/hand_fix")
    return g.dump(), save


def verify_diff(before, after, boxes):
    if before.size != after.size:
        raise ValueError("修复改变了原画幅。")
    diff = ImageChops.difference(before.convert("RGB"), after.convert("RGB"))
    r,g,b = diff.split()
    change = ImageChops.lighter(r, ImageChops.lighter(g,b))
    changed = sum(change.histogram()[1:])
    if not changed:
        raise ValueError("手部没有任何像素变化。")
    pen = ImageDraw.Draw(change)
    for x1,y1,x2,y2 in boxes:
        pen.rectangle((x1,y1,x2-1,y2-1), fill=0)
    if change.getbbox():
        raise ValueError("手框之外的像素发生变化，拒绝本次修复。")
    return changed


def repair(path, side, prompt, denoise):
    path = Path(path).resolve(strict=True)
    if not path.is_relative_to(Path(flow.OUTDIR).resolve()) or path.suffix.lower() != ".png":
        raise ValueError("修手只接收 refs/out 中已检查的本地光辉 PNG。")
    if not prompt.strip() or len(prompt)>500 or not .1 <= denoise <= .6:
        raise ValueError("局部描述须为 1 至 500 字，denoise 在 0.1 至 0.6 之间。")
    sha = qa.file_sha256(path)
    rec = qa.read_record(sha) or {}
    if (not sha or rec.get("sha256") != sha or rec.get("detector") != "ok"
            or rec.get("verdict") not in ("PASS","WARN","NEED_EYES")):
        raise ValueError("原图无有效检测记录或已判失败，不执行修复。")
    with Image.open(path) as im:
        meta = dict(im.text)
        source = im.convert("RGB")
    if meta.get("dsh_hand_patch"):
        raise ValueError("同一张图只做一次局部修复。")
    graph = json.loads(meta.get("prompt", "{}"))
    checkpoints = [n["inputs"]["ckpt_name"] for n in graph.values() if n.get("class_type")=="CheckpointLoaderSimple"]
    if len(checkpoints)!=1 or meta.get("dsh_engine") not in ("flow", "hq2"):
        raise ValueError("仅支持有原始底模记录的光辉成图。")
    if (rec.get("hands") != len(rec.get("handBoxes") or [])
            or rec.get("faces") != len(rec.get("faceBoxes") or [])):
        raise ValueError("手部或脸部检测框不完整，请重新核对原图。")
    layout = plan(rec, source.size, side)
    seed = int(meta["dsh_seed"])
    original = qa.png_positive_text(path)
    if qa.hand_box_conflict(original, source.size, layout["boxes"]):
        raise ValueError("指定手位与底部检测框不符，疑似框到脚，停止局部修复。")
    if not original or checkpoints[0] not in flow.options("ckpt"):
        raise ValueError("无法复用原提示词或底模。")
    layers = []
    for n in graph.values():
        if n.get("class_type") != "LoraLoader":
            continue
        layer = {k:n["inputs"][k] for k in ("lora_name","strength_model","strength_clip")}
        if (layer["lora_name"] not in flow.options("lora") or len(layers)>=6 or
                not all(math.isfinite(layer[k]) for k in ("strength_model","strength_clip"))):
            raise ValueError("原 LoRA 无法复用。")
        layers.append(layer)
    uploaded = flow.upload(str(path))
    if sha != qa.file_sha256(path):
        raise ValueError("原图已更换，停止修复。")
    nodes, save = hand_graph(uploaded, layout, checkpoints[0], layers, prompt, seed, denoise)
    timing = {}
    target, = flow.submit(nodes, save, timing=timing, check_style=rec["style"])
    if Path(target).samefile(path) or not Path(target).resolve().is_relative_to(Path(flow.OUTDIR).resolve()):
        raise ValueError("局部修复必须生成独立的新文件。")
    try:
        with Image.open(target) as result:
            changed = verify_diff(source, result, layout["boxes"])
        flow.stamp_png([target], {"dsh_engine":"flow", "dsh_steps":20, "dsh_seed":seed,
                                 "dsh_spatial_pose":meta.get("dsh_spatial_pose", ""),
                                 "dsh_hand_patch":sha, "dsh_parent_positive":original,
                                 "dsh_parent_explicit":int(bool(rec.get("explicit"))),
                                 "dsh_loras":meta.get("dsh_loras",""), "dsh_denoise":denoise})
        with Image.open(target) as result:
            if result.text.get("dsh_hand_patch") != sha:
                raise ValueError("未能记录修手来源。")
    except Exception:
        flow.cleanup_candidates([target])
        raise
    return {"path":target, "preview":flow.image_preview(target), "style":rec["style"], "seed":seed,
            "layout":layout, "changed":changed, "timing":timing}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("path")
    parser.add_argument("--side", choices=("left","right","both"), default="both")
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--denoise", type=float, default=.5)
    args = parser.parse_args()
    try:
        print(json.dumps(repair(args.path, args.side, args.prompt, args.denoise), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)

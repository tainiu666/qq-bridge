"""Advisory CLIP B/32 and LAION linear head. No network or implicit downloads."""
from pathlib import Path
from functools import lru_cache
import re
import sys

ROOT = Path(__file__).resolve().parents[1] / "models" / "art-quality"


@lru_cache(maxsize=1)
def backend():
    import numpy as np
    from tokenizers import Tokenizer
    runtime = str(ROOT / "runtime")
    if runtime not in sys.path:
        sys.path.insert(0, runtime)
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(ROOT / "model_quantized.onnx"), options,
                                 providers=["CPUExecutionProvider"])
    tokenizer = Tokenizer.from_file(str(ROOT / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=77)
    tokenizer.enable_padding(pad_id=49407, pad_token="<|endoftext|>")
    with np.load(ROOT / "linear.npz", allow_pickle=False) as f:
        return model, tokenizer, f["weight"], f["bias"]


# Contrastive probes are prompts to inspect, never a send gate.
PROBES = [
    (r"folding fan", "holding an open folding fan", "holding a stick"),
    (r"\bnight\b", "at night in the dark", "in daylight"),
    (r"sunrise|dawn", "at sunrise", "at night"),
    (r"\brain\w*\b", "in pouring rain", "in dry sunny weather"),
    (r"\bgloves?\b|gloved", "wearing gloves", "with bare hands"),
    (r"sunglasses", "wearing sunglasses", "without glasses"),
]


def assess(path, target=""):
    try:
        import numpy as np
        from PIL import Image, ImageOps
        session, tokenizer, weight, bias = backend()
        with Image.open(path) as src:
            # Preserve frame edges, where props and headdresses often sit.
            img = ImageOps.pad(src.convert("RGB"), (224, 224), Image.Resampling.BICUBIC,
                               color=(123, 117, 104))
        pixels = (np.asarray(img)/255 - [.48145466,.4578275,.40821073]) / [.26862954,.26130258,.27577711]
        target = target.strip()[:700]
        english = bool(re.search("[a-zA-Z]{3}", target)) and not re.search("[一-鿿]", target)
        texts = [target if english else "an illustration"]
        if english:
            for pattern, yes, no in PROBES:
                if re.search(pattern, target, re.I):
                    texts.extend(["a person " + yes, "a person " + no])
            if not re.search(r"bird|crow|raven|parrot|pigeon|owl", target, re.I):
                texts.extend(["a solo human portrait", "a person with a bird on their head"])
        enc = tokenizer.encode_batch(texts)
        t, v = session.run(["text_embeds","image_embeds"], dict(
            pixel_values=pixels.transpose(2,0,1)[None].astype(np.float32),
            input_ids=np.asarray([x.ids for x in enc],dtype=np.int64),
            attention_mask=np.asarray([x.attention_mask for x in enc],dtype=np.int64)))
        v = v[0]/max(1e-8,np.linalg.norm(v[0]))
        scores = (t @ v)/np.maximum(1e-8,np.linalg.norm(t,axis=1))
        result = dict(backend="clip-b32-laion", aesthetic=round(float((weight @ v + bias).item()),3))
        if english:
            result.update(semantic=round(float(scores[0]),4),
                          inspect=[texts[i] for i in range(1,len(texts),2)
                                   if scores[i]+.012 < scores[i+1]])
        return result
    except Exception as exc:
        return dict(backend="unavailable", error=str(exc)[:140])

def hand_landmarks(path, wrists=()):
    """MediaPipe Tasks API, CPU, locally staged model only."""
    runtime = str(ROOT / "runtime")
    if runtime not in sys.path:
        sys.path.insert(0, runtime)
    from PIL import Image
    import numpy as np
    import mediapipe as mp
    vision = mp.tasks.vision
    options = vision.HandLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_buffer=(ROOT / "hand_landmarker.task").read_bytes()),
        num_hands=4, min_hand_detection_confidence=.35, min_hand_presence_confidence=.4)
    with Image.open(path) as im, vision.HandLandmarker.create_from_options(options) as detector:
        w, h = im.size
        radius = int(.26*min(w,h))
        areas = [(0,0,w,h)]
        for wrist in wrists[:4]:
            x,y = int(wrist["x"]), int(wrist["y"])
            if 0 <= x < w and 0 <= y < h:
                areas.append((max(0,x-radius),max(0,y-radius),min(w,x+radius),min(h,y+radius)))
        found = []
        for left,top,right,bottom in areas:
            crop = im.crop((left,top,right,bottom)).convert("RGB")
            result = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.array(crop)))
            for points, side in zip(result.hand_landmarks, result.handedness):
                found.append((points,side,left,top,crop.width,crop.height))
            if left == top == 0 and right == w and bottom == h and found:
                break
    boxes = []
    for points, side, left, top, cw, ch in found:
        xs, ys = [left+p.x*cw for p in points], [top+p.y*ch for p in points]
        box = [max(0,int(min(xs))), max(0,int(min(ys))), min(w,int(max(xs))+1), min(h,int(max(ys))+1)]
        visible = sum(0 <= p.x <= 1 and 0 <= p.y <= 1 for p in points)
        boxes.append(dict(box=box, visible=visible, total=len(points), score=round(side[0].score,3)))
    return boxes


def hand_tones(path, boxes):
    """Report observed center colors only, without inferring object identity."""
    from PIL import Image, ImageStat
    colors = []
    with Image.open(path) as im:
        for x,y,r,b in boxes[:2]:
            dx,dy = (r-x)//4,(b-y)//4
            if r-x < 8 or b-y < 8 or not (0<=x<r<=im.width and 0<=y<b<=im.height):
                continue
            crop = im.crop((x+dx,y+dy,r-dx,b-dy)).convert("RGB")
            red,green,blue = ImageStat.Stat(crop).median
            tone = "偏紫红" if min(red,blue)-green > 20 else (
                "近中性暗色" if max(red,green,blue)<85 and max(red,green,blue)-min(red,green,blue)<20 else "受光或混色")
            colors.append(f"{tone} #{red:02x}{green:02x}{blue:02x}")
    return colors


def review_art(path, target, prompt, people=None):
    row = assess(path, target)
    try:
        import qa
        from hand_quality import inspect_hands
        row["hands"] = inspect_hands(path, qa.prescreen(path, .25, people, 0), prompt)
        if row["hands"]["boxes"] and re.search(r"glov(?:es?|ed)|手套", prompt, re.I):
            row["hands"]["center_colors"] = hand_tones(path, row["hands"]["boxes"])
        if not row["hands"]["boxes"] and "pose" in row["hands"]["source"]:
            # These are inspection crops, never report them as detected hands.
            from pose_local import detect
            pose = detect(path)
            w,h = pose["width"],pose["height"]
            r = int(.16*min(w,h))
            row["hands"]["wrist_crops"] = [
                [max(0,int(x)-r),max(0,int(y)-r),min(w,int(x)+r),min(h,int(y)+r)]
                for body in pose["poses"] for x,y,c in body[9:11] if c>.55 and 0<x<w and 0<y<h
            ][:2]
    except Exception as exc:
        row["hands"] = dict(source="unavailable", warnings=[str(exc)[:120]])
    return row

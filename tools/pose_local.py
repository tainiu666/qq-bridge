"""CPU-only COCO keypoints to OpenPose control maps. Refuse sparse detections."""
import argparse
import colorsys
import hashlib
import json
import math
import os
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / "models/pose/yolo11n-pose.pt"
# COCO right/left pairs, synthetic neck at 17
EDGES = [(17,6),(17,5),(6,8),(8,10),(5,7),(7,9),(17,12),(12,14),
         (14,16),(17,11),(11,13),(13,15),(17,0),(0,2),(2,4),(0,1),(1,3)]
ORDER = [0,17,6,8,10,5,7,9,12,14,16,11,13,15,2,1,4,3]


@lru_cache(maxsize=1)
def _model():
    from ultralytics import YOLO
    if not MODEL.is_file():
        raise FileNotFoundError(MODEL)
    return YOLO(str(MODEL))


def usable(points):
    return (len(points) == 17 and all(points[i][2] >= .45 for i in (5,6))
            and sum(p[2] >= .45 for p in points[5:]) >= 6)


def detect(path):
    path = Path(path)
    key = hashlib.sha256(path.read_bytes()).hexdigest()
    cached = ROOT / "state/pose-cache" / (key + "-" + str(MODEL.stat().st_mtime_ns) + ".json")
    if cached.exists():
        try:
            return json.loads(cached.read_text())
        except (ValueError, OSError):
            pass
    with Image.open(path) as im:
        result = _model().predict(im.convert("RGB"), device="cpu", verbose=False, conf=.32)[0]
    poses = []
    if result.keypoints is not None:
        for row in result.keypoints.data.cpu().tolist():
            if usable(row):
                poses.append(row)
    h,w = result.orig_shape
    data = dict(width=w, height=h, poses=poses, sha256=key)
    cached.parent.mkdir(parents=True, exist_ok=True)
    tmp = cached.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(cached)
    return data


def similarity(ref, candidate):
    """Compare limb directions and normalized placement, with a coverage penalty."""
    if len(ref["poses"]) != 1 or len(candidate["poses"]) != 1:
        return None
    def norm(data):
        return [(x/data["width"], y/data["height"], c) for x,y,c in data["poses"][0]]
    a,b = norm(ref),norm(candidate)
    common = [i for i in range(5,17) if min(a[i][2],b[i][2]) >= .45]
    if len(common) < 5:
        return None
    scores = []
    for i,j in EDGES:
        if i in common and j in common:
            def angle(row):
                return math.atan2(row[i][1]-row[j][1],row[i][0]-row[j][0])
            scores.append((1+math.cos(angle(a)-angle(b)))/2)
    if not scores:
        return None
    dist = sum(math.dist(a[i][:2],b[i][:2]) for i in common)/len(common)
    coverage = len(common)/sum(c >= .45 for x,y,c in a[5:])
    return round(coverage * (.7*sum(scores)/len(scores)+.3*max(0,1-3*dist)),4)


def render(data, dest):
    if not data["poses"]:
        raise ValueError("没有可靠骨架")
    canvas = Image.new("RGB", (data["width"],data["height"]))
    d = ImageDraw.Draw(canvas)
    r = max(2,round(min(canvas.size)/128))
    def color(i, value):
        return tuple(round(c*255) for c in colorsys.hsv_to_rgb(i/18,1,value))
    for row in data["poses"]:
        points = row + [[(a+b)/2 for a,b in zip(row[5],row[6])]]
        for k,(i,j) in enumerate(EDGES):
            if min(points[i][2],points[j][2]) >= .45:
                d.line(points[i][:2]+points[j][:2],color(k,.6),2*r)
        for k,i in enumerate(ORDER):
            x,y,c = points[i]
            if c >= .45:
                d.ellipse((x-r,y-r,x+r,y+r),fill=color(k,1))
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dest)
    dest.with_suffix(".json").write_text(json.dumps(data))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("images", nargs="+", type=Path)
    parser.add_argument("--out", type=Path, default=ROOT/"refs/openpose")
    args = parser.parse_args()
    for src in args.images:
        target = args.out / (src.stem+".png")
        if target.exists() or target.with_suffix(".json").exists():
            continue
        try:
            data = detect(src)
        except (OSError, ValueError, IndexError) as exc:
            print(src.name, "skip", str(exc)[:120], flush=True)
            continue
        print(src.name, len(data["poses"]), flush=True)
        expected = 2 if src.stem.startswith("pair") else 1
        if len(data["poses"]) == expected:
            render(data, target)

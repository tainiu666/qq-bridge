#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""身份相似度检查：对比源图与成图里的「人像/主体」像不像，给画图身份关做自动提示。

定位与边界：
  - 优先用本机 ultralytics 的 face_yolov8m.pt 找最大脸框；可用 --face-model 或
    环境变量 QQB_FACE_MODEL 覆盖；模型不可用/显式设为 none 时退化为中心区域
    （--fallback center|whole），并在结果里标明「未验证脸的位置」。
  - 真检测器跑通但任一侧没检测到脸：verdict=UNKNOWN，identity=null（不假装通过）。
  - 身份分数 0..1 越高越像，后端优先级：
      1) insightface + 本地模型目录（QQB_IDENTITY_MODEL_DIR）：embedding 余弦相似度；
      2) transformers + 本地 CLIP/DINO 权重目录（QQB_CLIP_DIR / QQB_DINO_DIR 或常见本地缓存）：
         图像特征余弦相似度（CLIP 不是人脸识别模型，区分力也有限）；
      3) classic_cv 后备（只依赖 numpy+PIL，cv2 可用但不强制）：pHash + HSV 直方图 +
         结构相关 + 边缘结构，归一化到 0..1。弱指标，阈值更保守。
  - 阈值：标准后端 >=0.78 KEEP，0.55~0.78 WARN，<0.55 DIFFERENT；
          classic_cv >=0.85 KEEP，0.65~0.85 WARN，<0.65 DIFFERENT。
  - 可选手部探测（--hand-probe）：用 hand_yolov8n.pt 报手框/数量差异/贴边等提示；
    本机没有手部关键点模型，指头数量/手型异常仍需人眼或额外关键点模型，结果不参与身份判定。

用法:
  python tools/identity_check.py --src a.png --gen b.png
  python tools/identity_check.py --src a.png --gen b.png --json --min-identity 0.78
  python tools/identity_check.py --src a.png --gen b.png --face-model none --json
  python tools/identity_check.py --src a.png --gen b.png --hand-probe --json

环境变量:
  QQB_FACE_MODEL / QQB_BBOX_DIR  人脸模型文件或 ultralytics bbox 目录（默认 face_yolov8m.pt）
  QQB_HAND_MODEL                 手部模型（默认 hand_yolov8n.pt）
  QQB_FACE_FALLBACK              没有可用人脸模型时的退化方式：center（默认）或 whole
  QQB_IDENTITY_MODEL_DIR         insightface 模型目录（含 .onnx 权重；不自动下载）
  QQB_IDENTITY_MODEL_NAME        insightface 模型名（默认按目录名/buffalo_l）
  QQB_CLIP_DIR / QQB_DINO_DIR    transformers CLIP/DINO 本地权重目录（不联网下载）

退出码：
  0 正常报告（未给 --min-identity 时一律只报告；给了且达标也返回 0）
  1 给了 --min-identity 但 identity 低于阈值，或算不出分（无脸/不可用）
  2 图片读不出来 / 参数错误
不写 state、不联网、不生成图片。
"""
import argparse
import functools
import contextlib
import glob
import importlib.util
import io
import json
import os
import sys

import numpy as np
from PIL import Image

# 阈值：标准后端（embedding/特征）与 classic_cv 弱后备分开，classic 更保守
THRESHOLDS = {
    'standard': {'keep': 0.78, 'warn': 0.55},
    'classic': {'keep': 0.85, 'warn': 0.65},
}
DEFAULT_FACE_MODEL = 'face_yolov8m.pt'
DEFAULT_HAND_MODEL = 'hand_yolov8n.pt'

try:
    RESAMPLE = Image.Resampling.LANCZOS
except AttributeError:  # 老版本 Pillow
    RESAMPLE = Image.LANCZOS

_YOLO_CACHE = {}
_INSIGHT_CACHE = {}


class ImageLoadError(Exception):
    """源图/成图读不出来（CLI 退出码 2）。"""


def load_image(path):
    try:
        with Image.open(path) as im:
            return im.convert('RGB')
    except Exception as e:
        raise ImageLoadError('读取图片失败 %s：%s' % (path, e))


# ---------------------------------------------------------------------------
# 模型路径解析（优先环境变量/参数，不写死用户目录，不联网下载）
# ---------------------------------------------------------------------------
def _candidate_bbox_dirs():
    dirs = []
    for key in ('QQB_BBOX_DIR', 'COMFYUI_BBOX_DIR'):
        v = os.environ.get(key)
        if v:
            dirs.append(os.path.expanduser(v))
    for key in ('COMFYUI_PATH', 'COMFYUI_DIR', 'COMFYUI_ROOT'):
        v = os.environ.get(key)
        if v:
            dirs.append(os.path.join(os.path.expanduser(v), 'models', 'ultralytics', 'bbox'))
    home = os.path.expanduser('~')
    dirs += [
        'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/models/ultralytics/bbox',
        os.path.join(home, 'ComfyUI', 'models', 'ultralytics', 'bbox'),
    ]
    out = []
    for d in dirs:
        d = os.path.abspath(d)
        if d not in out:
            out.append(d)
    return out


def resolve_model_path(explicit, env_key, filename):
    """解析模型文件：显式参数 > 环境变量 > 常见 bbox 目录；显式 none/off 为禁用。

    返回 (绝对路径或 None, 说明)。找不到不抛异常，由调用方退化并标注。
    """
    raw = explicit if explicit is not None and str(explicit).strip() != '' else os.environ.get(env_key, '')
    raw = str(raw or '').strip()
    if raw.lower() in ('none', 'off', 'false', '0', 'disable', 'disabled'):
        return None, '已禁用（%s）' % raw
    if raw:
        p = os.path.expanduser(raw)
        if os.path.isfile(p):
            return os.path.abspath(p), ''
        if os.path.isabs(p) or os.sep in p or (os.altsep and os.altsep in p):
            cands = [p]
        else:
            cands = [os.path.join(d, p) for d in _candidate_bbox_dirs()]
    else:
        cands = [os.path.join(d, filename) for d in _candidate_bbox_dirs()]
        cands.append(filename)
    for c in cands:
        if os.path.isfile(c):
            return os.path.abspath(c), ''
    label = raw or filename
    return None, '未找到模型文件 %s（可用参数或环境变量 %s 指定）' % (label, env_key)


def _load_yolo(model_path):
    from ultralytics import YOLO  # 延迟导入：纯经典后备/单测不碰 torch
    key = os.path.abspath(model_path)
    if key not in _YOLO_CACHE:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            _YOLO_CACHE[key] = YOLO(key)
    return _YOLO_CACHE[key]


def detect_objects(model_path, image_path, conf=0.35):
    """用指定 YOLO 权重跑一张图，返回 [{'box':[x1,y1,x2,y2], 'conf':float}, ...]。"""
    m = _load_yolo(model_path)
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            res = m.predict(str(image_path), conf=conf, verbose=False, device='cpu')
        except TypeError:  # 老版本 ultralytics 不接受 device
            res = m.predict(str(image_path), conf=conf, verbose=False)
    out = []
    if res:
        r = res[0]
        if r.boxes is not None:
            for b in r.boxes:
                x1, y1, x2, y2 = [float(v) for v in b.xyxy[0].tolist()]
                out.append({'box': [round(x1), round(y1), round(x2), round(y2)],
                            'conf': round(float(b.conf[0]), 3)})
    return out


def _box_area(box):
    return max(0.0, float(box[2]) - float(box[0])) * max(0.0, float(box[3]) - float(box[1]))


def _iou(a, b):
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if not inter:
        return 0.0
    ua = (ax2 - ax1) * (ay2 - ay1) + (bx2 - bx1) * (by2 - by1) - inter
    return inter / ua if ua else 0.0


def _dedupe_hits(hits, thr=0.5):
    """同一张脸/手被重复框出时按 IoU 合并，留置信度高的。"""
    keep = []
    for h in sorted(hits, key=lambda z: -z['conf']):
        if all(_iou(h['box'], k['box']) < thr for k in keep):
            keep.append(h)
    return keep


# ---------------------------------------------------------------------------
# 经典视觉后备（numpy/PIL 必需；cv2 可用但不强制）
# ---------------------------------------------------------------------------
def _gray(im, size):
    return np.asarray(im.convert('L').resize(size, RESAMPLE), dtype=np.float64)


def _dct_matrix(n):
    k = np.arange(n)[:, None]
    m = np.arange(n)[None, :]
    D = np.cos(np.pi * (2 * m + 1) * k / (2 * n)) * np.sqrt(2.0 / n)
    D[0, :] /= np.sqrt(2.0)
    return D


def phash_bits(im, hash_size=8, img_size=32):
    """感知哈希（DCT-II 低频符号），返回 64 位布尔数组。"""
    g = _gray(im, (img_size, img_size))
    D = _dct_matrix(img_size)
    dct = D @ g @ D.T
    low = dct[:hash_size, :hash_size].ravel()[1:]
    return low > np.median(low)


def phash_similarity(im_a, im_b):
    a, b = phash_bits(im_a), phash_bits(im_b)
    raw = float(np.mean(a == b))
    # 随机两图位一致率约 0.5：把 0.5 压到 0、1 保持 1，更接近「像不像」
    return float(np.clip((raw - 0.5) / 0.5, 0.0, 1.0))


def histogram_similarity(im_a, im_b):
    """HSV 三通道直方图交集（0..1），先各自缩到固定尺寸，抗画幅变化。"""
    def hist(im):
        arr = np.asarray(im.convert('RGB').resize((96, 96), RESAMPLE).convert('HSV'), dtype=np.int32)
        h, _ = np.histogramdd(arr.reshape(-1, 3), bins=(12, 4, 4),
                              range=((0, 256), (0, 256), (0, 256)))
        s = h.sum()
        return h / s if s else h
    return float(np.clip(np.minimum(hist(im_a), hist(im_b)).sum(), 0.0, 1.0))


def structure_similarity(im_a, im_b, size=(96, 96)):
    """灰度结构相关（去均值余弦），只看布局/明暗结构。"""
    a = _gray(im_a, size)
    b = _gray(im_b, size)
    a = a - a.mean()
    b = b - b.mean()
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if na < 1e-9 and nb < 1e-9:
        return 1.0
    if na < 1e-9 or nb < 1e-9:
        return 0.0
    return float(np.clip(np.dot(a.ravel(), b.ravel()) / (na * nb), 0.0, 1.0))


def edge_structure(im_a, im_b, size=(128, 128)):
    """边缘结构 F1：同尺寸下看梯度边缘是否落在同一位置。"""
    def edges(im):
        g = _gray(im, size)
        gy, gx = np.gradient(g)
        mag = np.hypot(gx, gy)
        if mag.max() < 1e-9:
            return np.zeros_like(mag, dtype=bool)
        return (mag >= np.quantile(mag, 0.90)) & (mag > 1e-9)
    ea, eb = edges(im_a), edges(im_b)
    sa, sb = float(ea.sum()), float(eb.sum())
    if sa == 0 and sb == 0:
        return 1.0
    if sa == 0 or sb == 0:
        return 0.0
    tp = float(np.logical_and(ea, eb).sum())
    if tp == 0:
        return 0.0
    prec, rec = tp / sa, tp / sb
    return float(np.clip(2 * prec * rec / (prec + rec + 1e-12), 0.0, 1.0))


def classic_identity(face_a, face_b):
    """经典后备：pHash + HSV 直方图 + 结构相关 + 边缘结构 → 0..1。

    返回 (分数, 分项)。权重按经验折中：同图/轻微改光色仍高，明显换人/换色块明显低。
    """
    comps = {
        'phash': phash_similarity(face_a, face_b),
        'histogram': histogram_similarity(face_a, face_b),
        'structure': structure_similarity(face_a, face_b),
        'edge': edge_structure(face_a, face_b),
    }
    score = (0.30 * comps['phash'] + 0.25 * comps['histogram']
             + 0.25 * comps['structure'] + 0.20 * comps['edge'])
    return float(np.clip(score, 0.0, 1.0)), comps


# ---------------------------------------------------------------------------
# 后端 a：insightface（本地包 + 本地模型目录）
# ---------------------------------------------------------------------------
def _resolve_insightface_model():
    raw = os.environ.get('QQB_IDENTITY_MODEL_DIR', '').strip()
    if not raw:
        return None, None, '未设置 QQB_IDENTITY_MODEL_DIR（不自动下载模型）'
    p = os.path.abspath(os.path.expanduser(raw))
    if not os.path.isdir(p):
        return None, None, '模型目录不存在：%s' % p
    model_dir = p
    root = p
    name = os.environ.get('QQB_IDENTITY_MODEL_NAME', '').strip()
    models_dir = os.path.join(p, 'models')
    if os.path.isdir(models_dir):
        root = p
        if not name:
            subs = [d for d in sorted(os.listdir(models_dir))
                    if os.path.isdir(os.path.join(models_dir, d))]
            if subs:
                name = subs[0]
        if not name:
            return None, None, '模型根目录下没有 models/<name> 子目录：%s' % p
        model_dir = os.path.join(models_dir, name)
    elif os.path.basename(os.path.dirname(p)).lower() == 'models':
        root = os.path.dirname(os.path.dirname(p))
        name = name or os.path.basename(p)
        model_dir = p
    else:
        return None, None, 'QQB_IDENTITY_MODEL_DIR 应指向 insightface 的 models/<name> 目录或 .insightface 根目录'
    if not glob.glob(os.path.join(model_dir, '*.onnx')):
        return None, None, '目录里没有 .onnx 权重：%s' % model_dir
    return root, name, ''


def _insightface_ready():
    if importlib.util.find_spec('insightface') is None:
        return None, None, '未安装 insightface'
    if importlib.util.find_spec('onnxruntime') is None:
        return None, None, '未安装 onnxruntime（insightface 依赖）'
    return _resolve_insightface_model()


def _insightface_similarity(im_a, im_b, root, name):
    key = (root, name)
    if key not in _INSIGHT_CACHE:
        from insightface.app import FaceAnalysis
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            app = FaceAnalysis(name=name, root=root, providers=['CPUExecutionProvider'])
            app.prepare(ctx_id=-1, det_size=(640, 640))
        _INSIGHT_CACHE[key] = app
    app = _INSIGHT_CACHE[key]

    def emb(im):
        arr = np.asarray(im.convert('RGB'))[:, :, ::-1].copy()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            faces = app.get(arr)
        if not faces:
            return None
        best = max(faces, key=lambda f: _box_area([float(v) for v in f.bbox]))
        e = getattr(best, 'normed_embedding', None)
        if e is None:
            e = getattr(best, 'embedding', None)
        if e is None:
            return None
        e = np.asarray(e, dtype=np.float64).ravel()
        n = float(np.linalg.norm(e))
        return e / n if n > 1e-9 else None

    ea, eb = emb(im_a), emb(im_b)
    if ea is None or eb is None:
        return None
    return float(np.clip(np.dot(ea, eb), 0.0, 1.0))


# ---------------------------------------------------------------------------
# 后端 b：transformers CLIP / DINO（只用本地权重，不联网下载）
# ---------------------------------------------------------------------------
def _valid_model_dir(p):
    if not p or not os.path.isdir(p):
        return False
    if not os.path.isfile(os.path.join(p, 'config.json')):
        return False
    try:
        for n in os.listdir(p):
            low = n.lower()
            if low.endswith(('.safetensors', '.bin', '.pt', '.pth')) and os.path.isfile(os.path.join(p, n)):
                return True
    except OSError:
        pass
    return False


def _candidate_feature_dirs():
    dirs = []
    for key in ('QQB_CLIP_DIR', 'QQB_DINO_DIR'):
        v = os.environ.get(key, '').strip()
        if v:
            dirs.append(os.path.expanduser(v))
    for d in _candidate_bbox_dirs():
        models = os.path.dirname(os.path.dirname(d))
        for sub in ('clip', 'clip_vision', 'dino', 'dinov2'):
            dirs.append(os.path.join(models, sub))
    repo_models = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'models')
    for sub in ('clip', 'clip_vision', 'dino'):
        dirs.append(os.path.join(repo_models, sub))
    hf_hub = os.path.join(os.path.expanduser('~'), '.cache', 'huggingface', 'hub')
    if os.path.isdir(hf_hub):
        try:
            for name in sorted(os.listdir(hf_hub)):
                low = name.lower()
                if 'clip' not in low and 'dino' not in low:
                    continue
                snap = os.path.join(hf_hub, name, 'snapshots')
                if os.path.isdir(snap):
                    for s in sorted(os.listdir(snap)):
                        dirs.append(os.path.join(snap, s))
        except OSError:
            pass
    out = []
    for d in dirs:
        d = os.path.abspath(d)
        if d not in out:
            out.append(d)
    return out


def _resolve_feature_dir():
    explicit = (os.environ.get('QQB_CLIP_DIR') or os.environ.get('QQB_DINO_DIR') or '').strip()
    for d in _candidate_feature_dirs():
        if _valid_model_dir(d):
            return d, ''
    if explicit:
        return None, '指定的本地权重目录无效（需要 config.json + 权重文件）：%s' % explicit
    return None, '未找到本地 CLIP/DINO 权重目录（可设 QQB_CLIP_DIR 或放入 models/clip 等）'


@functools.lru_cache(maxsize=1)
def _feature_encoder(model_dir, version):
    os.environ.setdefault('HF_HUB_OFFLINE', '1')
    os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    import torch
    from transformers import AutoConfig, AutoImageProcessor, AutoModel

    cfg = AutoConfig.from_pretrained(model_dir, local_files_only=True)
    mtype = str(getattr(cfg, 'model_type', '')).lower()
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        if mtype == 'clip':
            from transformers import CLIPImageProcessor, CLIPModel
            model = CLIPModel.from_pretrained(model_dir, local_files_only=True)
            proc = CLIPImageProcessor.from_pretrained(model_dir, local_files_only=True)

            def feat(im):
                inputs = proc(images=im, return_tensors='pt')
                with torch.no_grad():
                    f = model.get_image_features(**inputs)
                return f[0].detach().cpu().numpy().astype(np.float64)
            kind = 'clip'
        else:
            model = AutoModel.from_pretrained(model_dir, local_files_only=True)
            proc = AutoImageProcessor.from_pretrained(model_dir, local_files_only=True)

            def feat(im):
                inputs = proc(images=im, return_tensors='pt')
                with torch.no_grad():
                    out = model(**inputs)
                f = getattr(out, 'pooler_output', None)
                if f is None:
                    f = out.last_hidden_state.mean(dim=1)
                return f[0].detach().cpu().numpy().astype(np.float64)
            kind = 'clip' if 'clip' in mtype else 'dino'
        model.eval()
        return feat, kind


@functools.lru_cache(maxsize=24)
def _vector(model_dir, version, pixels):
    feat, kind = _feature_encoder(model_dir, version)
    return feat(Image.frombytes("RGB", *pixels)), kind


def _transformers_similarity(im_a, im_b, model_dir):
    # Preserve crop aspect ratio for the model processor, cache repeated references.
    version = tuple((f, os.stat(os.path.join(model_dir, f)).st_mtime_ns)
                    for f in sorted(os.listdir(model_dir)) if f.endswith((".json",".safetensors",".bin")))
    def feature(im):
        im = im.convert("RGB")
        im.thumbnail((512,512))
        return _vector(model_dir, version, (im.size, im.tobytes()))
    fa,kind = feature(im_a)
    fb,_ = feature(im_b)
    na, nb = float(np.linalg.norm(fa)), float(np.linalg.norm(fb))
    if na < 1e-9 or nb < 1e-9:
        return None, kind
    cos = float(np.dot(fa, fb) / (na * nb))
    return float(np.clip(cos, 0.0, 1.0)), kind


# ---------------------------------------------------------------------------
# 后端调度与判定
# ---------------------------------------------------------------------------
def classify_verdict(identity, backend='classic_cv'):
    """按后端对应的阈值给 KEEP/WARN/DIFFERENT；identity 为 None → UNKNOWN。"""
    if identity is None:
        return 'UNKNOWN'
    t = THRESHOLDS['classic'] if backend == 'classic_cv' else THRESHOLDS['standard']
    if identity >= t['keep']:
        return 'KEEP'
    if identity >= t['warn']:
        return 'WARN'
    return 'DIFFERENT'


def compute_identity(src_im, gen_im, crop_src, crop_gen):
    """按 insightface > transformers CLIP/DINO > classic_cv 选后端，返回 (backend, score, metrics, notes)。"""
    notes = []
    if os.environ.get("QQB_IDENTITY_BACKEND") == "classic_cv":
        score, comps = classic_identity(crop_src, crop_gen)
        return 'classic_cv', score, comps, ['显式使用 classic_cv']
    root, name, why = _insightface_ready()
    if root:
        try:
            score = _insightface_similarity(src_im, gen_im, root, name)
            if score is not None:
                return 'insightface', score, {'kind': 'arcface_embedding_cosine'}, notes
            notes.append('insightface 未能从源图/成图提取人脸 embedding，尝试下一后端')
        except Exception as e:
            notes.append('insightface 不可用（%s），尝试下一后端' % str(e)[:120])
    else:
        notes.append('跳过 insightface：%s' % why)

    if importlib.util.find_spec('transformers') is not None and importlib.util.find_spec('torch') is not None:
        fdir, fwhy = _resolve_feature_dir()
        if fdir:
            try:
                score, kind = _transformers_similarity(crop_src, crop_gen, fdir)
                if score is not None:
                    backend = 'transformers_clip' if kind == 'clip' else 'transformers_dino'
                    return backend, score, {'kind': backend, 'model_dir': fdir}, notes
                notes.append('transformers 图像特征为空，尝试 classic_cv')
            except Exception as e:
                notes.append('transformers 本地模型加载失败（%s），尝试 classic_cv' % str(e)[:120])
        else:
            notes.append('跳过 transformers CLIP/DINO：%s' % fwhy)
    else:
        notes.append('跳过 transformers CLIP/DINO：未安装 transformers 或 torch')

    score, comps = classic_identity(crop_src, crop_gen)
    return 'classic_cv', score, comps, notes


def _fallback_box(im, mode):
    w, h = im.size
    if mode == 'whole':
        return [0, 0, int(w), int(h)]
    x1, y1 = int(round(w * 0.10)), int(round(h * 0.10))
    x2, y2 = int(round(w * 0.90)), int(round(h * 0.90))
    if x2 <= x1:
        x2 = x1 + 1
    if y2 <= y1:
        y2 = y1 + 1
    return [x1, y1, x2, y2]


def _crop_box(im, box, margin=0.0):
    w, h = im.size
    x1, y1, x2, y2 = [float(v) for v in box]
    bw, bh = max(1.0, x2 - x1), max(1.0, y2 - y1)
    x1 -= bw * margin
    y1 -= bh * margin
    x2 += bw * margin
    y2 += bh * margin
    x1 = max(0, int(round(x1)))
    y1 = max(0, int(round(y1)))
    x2 = min(w, max(x1 + 1, int(round(x2))))
    y2 = min(h, max(y1 + 1, int(round(y2))))
    return im.crop((x1, y1, x2, y2))


def _classic_note():
    return ('经典视觉后备（pHash + HSV 直方图 + 结构相关 + 边缘结构），区分力有限，'
            '只能辅助发现明显不像，不能代替人脸识别模型或人眼；阈值按 classic_cv 更保守。')


def evaluate(src_path, gen_path, face_model=None, fallback='center', conf=0.35):
    """核心流程：找脸 → 裁脸/退化 → 算身份分 → 给判定。不写文件、不联网。"""
    src_im = load_image(src_path)
    gen_im = load_image(gen_path)
    if fallback not in ('center', 'whole'):
        fallback = 'center'
    report = {
        'src': src_path,
        'gen': gen_path,
        'available': False,
        'backend': 'none',
        'identity': None,
        'verdict': 'UNKNOWN',
        'faces_src': [],
        'faces_gen': [],
        'face_regions': {'src': None, 'gen': None},
        'detector': {},
        'thresholds': dict(THRESHOLDS['standard']),
        'note': '',
        'reasons': [],
        'metrics': {},
    }
    reasons = report['reasons']

    face_path, face_note = resolve_model_path(face_model, 'QQB_FACE_MODEL', DEFAULT_FACE_MODEL)
    det_info = {'model': face_path, 'used': False, 'degraded': False, 'reason': face_note}
    detector_ok = False
    faces_src, faces_gen = [], []
    if face_path:
        try:
            faces_src = _dedupe_hits(detect_objects(face_path, src_path, conf))
            faces_gen = _dedupe_hits(detect_objects(face_path, gen_path, conf))
            faces_src.sort(key=lambda h: -_box_area(h['box']))
            faces_gen.sort(key=lambda h: -_box_area(h['box']))
            detector_ok = True
            det_info['used'] = True
            det_info['reason'] = ''
        except Exception as e:
            det_info['reason'] = '人脸模型加载/推理失败：%s' % str(e)[:200]
            detector_ok = False
    report['faces_src'] = faces_src
    report['faces_gen'] = faces_gen
    report['detector']['face'] = det_info

    # 真检测器跑通但没脸 → 明确 UNKNOWN/NO_FACE，不假装通过
    if detector_ok and (not faces_src or not faces_gen):
        missing = []
        if not faces_src:
            missing.append('源图')
        if not faces_gen:
            missing.append('成图')
        reasons.append('NO_FACE：%s未检测到人脸' % '、'.join(missing))
        report['note'] = '未检测到人脸，无法比较身份；verdict=UNKNOWN，identity=null（不假装通过）。'
        return report

    if detector_ok:
        box_src, box_gen = faces_src[0]['box'], faces_gen[0]['box']
        report['face_regions'] = {
            'src': {'mode': 'face_yolo', 'box': box_src},
            'gen': {'mode': 'face_yolo', 'box': box_gen},
        }
        reasons.append('人脸检测：源图 %d 张 / 成图 %d 张，取最大脸框裁脸' % (len(faces_src), len(faces_gen)))
        crop_src = _crop_box(src_im, box_src, 0.08)
        crop_gen = _crop_box(gen_im, box_gen, 0.08)
    else:
        mode = 'whole' if fallback == 'whole' else 'center'
        box_src = _fallback_box(src_im, mode)
        box_gen = _fallback_box(gen_im, mode)
        report['face_regions'] = {
            'src': {'mode': mode, 'box': box_src},
            'gen': {'mode': mode, 'box': box_gen},
        }
        det_info['degraded'] = True
        reasons.append('人脸检测未启用/不可用（%s），退化为中心区域比较，未验证脸的位置'
                       % (det_info['reason'] or '未找到模型'))
        crop_src = _crop_box(src_im, box_src, 0.0)
        crop_gen = _crop_box(gen_im, box_gen, 0.0)

    backend, score, metrics, backend_notes = compute_identity(src_im, gen_im, crop_src, crop_gen)
    reasons.extend(backend_notes)
    score = float(np.clip(float(score), 0.0, 1.0))
    verdict = classify_verdict(score, backend)
    thresholds = dict(THRESHOLDS['classic'] if backend == 'classic_cv' else THRESHOLDS['standard'])
    clean_metrics = {}
    for k, v in (metrics or {}).items():
        if isinstance(v, (int, float, np.floating)):
            clean_metrics[k] = round(float(v), 4)
        else:
            clean_metrics[k] = v
    if backend == 'classic_cv':
        note = _classic_note()
    elif backend == 'insightface':
        note = 'insightface 人脸 embedding 余弦相似度；极端角度/遮挡仍建议人眼复核。'
    elif backend == 'transformers_clip':
        note = 'CLIP 图像特征余弦相似度；CLIP 不是人脸身份模型，分数只作参考，需人眼核对。'
    else:
        note = 'DINO 图像特征余弦相似度；只反映整体外观，脸像不像仍建议人眼核对。'
    if det_info.get('degraded'):
        note += ' 人脸检测模型未启用/不可用，本次退化为中心区域比较（未验证脸位置）。'
    report.update({
        'available': True,
        'backend': backend,
        'identity': round(score, 4),
        'verdict': verdict,
        'thresholds': thresholds,
        'metrics': clean_metrics,
        'note': note,
    })
    reasons.append('identity=%.4f，阈值 KEEP>=%.2f / WARN>=%.2f → %s（%s）'
                   % (score, thresholds['keep'], thresholds['warn'], verdict, backend))
    return report


# ---------------------------------------------------------------------------
# 可选手部/手指异常探测（不参与身份判定）
# ---------------------------------------------------------------------------
def _box_touches_edge(box, size, margin=2):
    w, h = size
    x1, y1, x2, y2 = box
    return x1 <= margin or y1 <= margin or x2 >= w - margin or y2 >= h - margin


def probe_hands(src_path, gen_path, hand_model=None, conf=0.35, hand_conf=0.5):
    """可选手部探测：hand_yolov8n.pt 手框 + 数量差异/贴边提示。

    本机没有手部关键点模型，指头数量/粘连/多指无法自动判定，仍需人眼或额外关键点模型。
    返回结构始终包含 available(bool)、note、flags、anomalies，模型缺失时优雅跳过。
    """
    out = {
        'available': False,
        'model': None,
        'skipped': '',
        'count_src': 0,
        'count_gen': 0,
        'hands_src': [],
        'hands_gen': [],
        'hands_weak_gen': [],
        'flags': [],
        'anomalies': [],
        'note': '可选手部探测：只有 hand_yolov8n.pt 手框与数量/贴边提示，没有手部关键点模型，'
                '指头数量、粘连、多指等异常仍需人眼（audit_sheet）确认；不参与身份判定。',
        'finger_anomaly': {'checked': False,
                           'reason': '没有手部关键点模型，指头数量/手型异常无法自动判定'},
    }
    path, note = resolve_model_path(hand_model, 'QQB_HAND_MODEL', DEFAULT_HAND_MODEL)
    out['model'] = path
    if not path:
        out['skipped'] = note
        out['flags'].append('手部模型不可用，跳过可选探测：%s' % note)
        return out
    try:
        src_hits = _dedupe_hits(detect_objects(path, src_path, conf))
        gen_hits_all = _dedupe_hits(detect_objects(path, gen_path, conf))
        src_im = load_image(src_path)
        gen_im = load_image(gen_path)
    except Exception as e:
        out['skipped'] = '手部模型加载/推理失败：%s' % str(e)[:200]
        out['flags'].append('手部探测失败，跳过：%s' % out['skipped'])
        return out
    out['available'] = True
    src_keep = [h for h in src_hits if h['conf'] >= hand_conf]
    gen_keep = [h for h in gen_hits_all if h['conf'] >= hand_conf]
    gen_weak = [h for h in gen_hits_all if h['conf'] < hand_conf]
    out['hands_src'] = [dict(h) for h in src_keep]
    out['hands_gen'] = [dict(h) for h in gen_keep]
    out['hands_weak_gen'] = [dict(h) for h in gen_weak]
    out['count_src'] = len(src_keep)
    out['count_gen'] = len(gen_keep)
    if not gen_keep:
        out['flags'].append('未检测到高置信度手框：可能被遮挡/出框，也可能手画糊了；该有手时看原图核对')
    if gen_weak:
        out['flags'].append('另有 %d 个低置信度疑似手框（%s）已忽略，不据此判多手/异常'
                            % (len(gen_weak), '、'.join('%.2f' % h['conf'] for h in gen_weak)))
    diff = len(gen_keep) - len(src_keep)
    if abs(diff) >= 2:
        out['anomalies'].append('成图与源图手数相差 %+d（源 %d / 成 %d），核对是否多手/漏手/遮挡'
                                % (diff, len(src_keep), len(gen_keep)))
    if len(gen_keep) > 2 * max(1, len(src_keep)):
        out['anomalies'].append('高置信度手框 %d 个，明显多于源图 %d 个，疑似多手或交叠误检'
                                % (len(gen_keep), len(src_keep)))
    for h in gen_keep:
        if _box_touches_edge(h['box'], gen_im.size):
            out['flags'].append('手框贴边/出框（box=%s）：核对是否被裁掉或手画到画面外' % h['box'])
    return out


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def _print_text(report):
    print('IDENTITY=%s VERDICT=%s BACKEND=%s'
          % ('NA' if report.get('identity') is None else '%.4f' % report['identity'],
             report.get('verdict'), report.get('backend')))
    fs = report.get('faces_src') or []
    fg = report.get('faces_gen') or []
    modes = []
    regions = report.get('face_regions') or {}
    for side in ('src', 'gen'):
        reg = regions.get(side) or {}
        if reg.get('mode'):
            modes.append('%s=%s' % (side, reg['mode']))
    print('FACES src=%d gen=%d%s' % (len(fs), len(fg),
                                    (' MODE=' + ','.join(modes)) if modes else ''))
    metrics = report.get('metrics') or {}
    numeric = [(k, v) for k, v in metrics.items() if isinstance(v, (int, float))]
    if numeric:
        print('METRICS ' + ' '.join('%s=%.4f' % (k, v) for k, v in numeric))
    if report.get('note'):
        print('NOTE ' + report['note'])
    for r in report.get('reasons') or []:
        print('  - ' + r)
    hp = report.get('hand_probe')
    if hp:
        if hp.get('available'):
            print('HAND_PROBE src=%d gen=%d（可选，仅手框/数量；指头仍需人眼）'
                  % (hp.get('count_src', 0), hp.get('count_gen', 0)))
        else:
            print('HAND_PROBE unavailable: %s' % hp.get('skipped', ''))
        for f in hp.get('flags') or []:
            print('  ! ' + f)
        for a in hp.get('anomalies') or []:
            print('  ! ' + a)


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8')
        except Exception:
            pass
    default_fallback = os.environ.get('QQB_FACE_FALLBACK', 'center').strip().lower()
    if default_fallback not in ('center', 'whole'):
        default_fallback = 'center'
    ap = argparse.ArgumentParser(
        description='身份相似度自检：源图 vs 成图的人脸/主体像不像（辅助指标，人眼仍要看）',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog='环境变量：QQB_FACE_MODEL / QQB_BBOX_DIR / QQB_IDENTITY_MODEL_DIR / '
               'QQB_IDENTITY_MODEL_NAME / QQB_CLIP_DIR / QQB_DINO_DIR / QQB_HAND_MODEL / '
               'QQB_FACE_FALLBACK。不联网、不写 state。')
    ap.add_argument('--src', required=True, help='源图（身份参考）')
    ap.add_argument('--gen', required=True, help='成图')
    ap.add_argument('--json', action='store_true', help='只输出 JSON')
    ap.add_argument('--min-identity', type=float, default=None,
                    help='低于该值或算不出分时退出码 1；不给则只报告不拦截')
    ap.add_argument('--face-model', default=None,
                    help='人脸模型文件或文件名（默认 face_yolov8m.pt；也可用 QQB_FACE_MODEL；'
                         '设为 none 强制中心区域退化）')
    ap.add_argument('--fallback', choices=('center', 'whole'), default=default_fallback,
                    help='没有人脸模型时退化区域：center=中心 80%% 区域（默认），whole=整图')
    ap.add_argument('--conf', type=float, default=0.35, help='人脸/手框置信度门槛')
    ap.add_argument('--hand-probe', action='store_true',
                    help='可选手部探测（hand_yolov8n.pt）：手框/数量差异/贴边提示，指头仍需人眼')
    ap.add_argument('--hand-model', default=None, help='手部模型文件或文件名（默认 hand_yolov8n.pt）')
    ap.add_argument('--hand-conf', type=float, default=0.5, help='手框计数置信度门槛')
    a = ap.parse_args(argv)

    if a.min_identity is not None and not (0.0 <= a.min_identity <= 1.0):
        print('--min-identity 应在 0..1 之间', file=sys.stderr)
        return 2
    try:
        report = evaluate(a.src, a.gen, face_model=a.face_model,
                          fallback=a.fallback, conf=a.conf)
    except ImageLoadError as e:
        print(str(e), file=sys.stderr)
        return 2

    if a.hand_probe:
        report['hand_probe'] = probe_hands(a.src, a.gen, hand_model=a.hand_model,
                                           conf=a.conf, hand_conf=a.hand_conf)

    fail_msg = None
    if a.min_identity is not None:
        report['min_identity'] = a.min_identity
        identity = report.get('identity')
        if identity is None:
            fail_msg = ('无法计算身份相似度（%s），按 --min-identity %.2f 判为不达标'
                        % (report.get('verdict'), a.min_identity))
        elif identity < a.min_identity:
            fail_msg = ('身份相似度 %.4f < --min-identity %.2f，判为不达标'
                        % (identity, a.min_identity))
        report['passed'] = fail_msg is None
        if fail_msg:
            report['reasons'].append('门禁：' + fail_msg)

    if a.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        _print_text(report)

    if fail_msg:
        print('身份不达标：' + fail_msg, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

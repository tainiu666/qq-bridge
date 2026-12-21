# 声纹相似度：把两段音频压成 192 维说话人嵌入，算余弦。
#
# 为什么需要：学嗓子 / 合成语音的「像不像」以前只能靠静音比例、时长这些间接指标猜。
# 这里用魔搭的 CAM++（campplus_cn_common.bin，28MB）+ funasr 自带的 CAMPPlus 结构，
# 权重能 strict=True 完整加载（实测 missing 0 / unexpected 0）。
#
# 用法：python voice-sim.py --ref a.wav --gen b.wav [--gen c.wav ...]
# 输出：{"ok":true,"ref":"a.wav","scores":[{"gen":"b.wav","score":0.83}]}
# 模型缺失 → {"ok":false,"error":"..."}，调用方自己决定降级。

import argparse
import glob
import json
import os
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass

import torch
import torchaudio
from funasr.models.campplus.model import CAMPPlus

DEFAULT_BIN_CANDIDATES = [
    os.environ.get('CAMPPLUS_MODEL', ''),
    os.path.join(os.environ.get('SING_SVC_DIR') or 'F:/tts/seed-vc-main', 'checkpoints', 'campplus_cn_common.bin'),
    os.path.expanduser('~/.cache/modelscope/models/iic--speech_campplus_sv_zh-cn_16k-common/snapshots/*/campplus_cn_common.bin'),
    os.path.expanduser('~/.cache/modelscope/models/damo--speech_campplus_sv_zh-cn_16k-common/snapshots/*/campplus_cn_common.bin'),
]

_cache = {}


def find_model():
    for cand in DEFAULT_BIN_CANDIDATES:
        if not cand:
            continue
        hits = sorted(glob.glob(cand))
        for h in hits:
            if os.path.isfile(h) and os.path.getsize(h) > 10 * 1024 * 1024:
                return h
    return ''


def load_model():
    if 'm' in _cache:
        return _cache['m']
    path = find_model()
    if not path:
        raise FileNotFoundError('找不到 campplus_cn_common.bin（可用 CAMPPLUS_MODEL 指定）')
    sd = torch.load(path, map_location='cpu', weights_only=True)
    m = CAMPPlus(feat_dim=80, embedding_size=192)
    m.load_state_dict(sd, strict=True)
    m.eval()
    _cache['m'] = m
    return m


def fbank_of(path):
    wav, sr = torchaudio.load(path)
    wav = wav.float()
    if wav.dim() > 1:
        wav = wav.mean(dim=0, keepdim=True)
    if sr != 16000:
        wav = torchaudio.functional.resample(wav, sr, 16000)
    # kaldi fbank 要 16bit 量级；dither=0 保证可复现
    wav = wav * 32768.0
    feat = torchaudio.compliance.kaldi.fbank(wav, num_mel_bins=80, sample_frequency=16000, dither=0.0)
    feat = feat - feat.mean(dim=0, keepdim=True)
    if feat.shape[0] < 20:
        raise ValueError('音频太短（不到 0.2 秒有效帧）：' + os.path.basename(path))
    return feat.unsqueeze(0)


def embed(path):
    m = load_model()
    with torch.no_grad():
        e = m(fbank_of(path))
    e = e.squeeze(0).float()
    return e / e.norm().clamp_min(1e-6)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ref', required=True)
    ap.add_argument('--gen', action='append', default=[])
    args = ap.parse_args()
    try:
        r = embed(args.ref)
        scores = []
        for g in args.gen:
            s = float(torch.dot(r, embed(g)))
            scores.append({'gen': g, 'score': round(s, 4)})
        print(json.dumps({'ok': True, 'ref': args.ref, 'scores': scores}, ensure_ascii=False), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({'ok': False, 'error': type(e).__name__ + ': ' + str(e)[:300]}, ensure_ascii=False), flush=True)
        sys.exit(1)


if __name__ == '__main__':
    main()

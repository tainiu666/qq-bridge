#!/usr/bin/env python3
"""常驻声纹 / MOS 打分 worker：stdin JSONL 请求，stdout JSONL 响应。

- 懒加载并复用三套模型：ERes2NetV2（同 voice-sim2.py）、CAM++（同 voice-sim.py）、DNSMOS（同 mos-score.py）。
- 请求串行处理；空闲超过 --idle-ms 自动退出，由调用方按需重建。
- 失败回复 {"id":..,"ok":false,"error":".."}，调用方负责异步单次脚本兜底。
"""
import argparse
import glob
import importlib.util
import json
import math
import os
from contextlib import redirect_stdout
import sys
import threading

BASE_CWD = os.getcwd()


def _abs(p):
    return p if os.path.isabs(p) else os.path.abspath(os.path.join(BASE_CWD, p))


# ---------- ERes2NetV2（同 voice-sim2.py，CPU） ----------

def _load_eres():
    root = os.environ.get('GPT_SOVITS_ROOT') or 'F:/tts/GPT-SoVITS-main'
    for p in (root, root + '/GPT_SoVITS'):
        if p not in sys.path:
            sys.path.insert(0, p)
    os.chdir(root)
    import torch
    import torchaudio
    torch.set_grad_enabled(False)
    from sv import SV
    sv = SV('cpu', False)
    return {'torch': torch, 'torchaudio': torchaudio, 'sv': sv}


def _run_eres(m, params):
    torch, torchaudio, sv = m['torch'], m['torchaudio'], m['sv']

    def emb(path):
        wav, sr = torchaudio.load(path)
        wav = wav.mean(0, keepdim=True) if wav.shape[0] > 1 else wav[:1]
        if sr != 16000:
            wav = torchaudio.functional.resample(wav, sr, 16000)
        w = wav[0].to('cpu')
        e = sv.compute_embedding3(w.unsqueeze(0)).reshape(-1).float()
        return e / (e.norm() + 1e-9)

    r = emb(params['ref'])
    return [{'file': os.path.basename(g), 'sim': round(float(torch.dot(r, emb(a))), 4)}
            for g, a in zip(params['gens'], params['abs_gens'])]


# ---------- CAM++（同 voice-sim.py） ----------

def _find_campplus():
    cands = [
        os.environ.get('CAMPPLUS_MODEL', ''),
        os.path.join(os.environ.get('SING_SVC_DIR') or 'F:/tts/seed-vc-main', 'checkpoints', 'campplus_cn_common.bin'),
        os.path.expanduser('~/.cache/modelscope/models/iic--speech_campplus_sv_zh-cn_16k-common/snapshots/*/campplus_cn_common.bin'),
        os.path.expanduser('~/.cache/modelscope/models/damo--speech_campplus_sv_zh-cn_16k-common/snapshots/*/campplus_cn_common.bin'),
    ]
    for cand in cands:
        if not cand:
            continue
        for h in sorted(glob.glob(cand)):
            if os.path.isfile(h) and os.path.getsize(h) > 10 * 1024 * 1024:
                return h
    return ''


def _load_cam():
    import torch
    import torchaudio
    from funasr.models.campplus.model import CAMPPlus
    path = _find_campplus()
    if not path:
        raise FileNotFoundError('找不到 campplus_cn_common.bin（可用 CAMPPLUS_MODEL 指定）')
    sd = torch.load(path, map_location='cpu', weights_only=True)
    model = CAMPPlus(feat_dim=80, embedding_size=192)
    model.load_state_dict(sd, strict=True)
    model.eval()
    return {'torch': torch, 'torchaudio': torchaudio, 'model': model}


def _run_cam(m, params):
    torch, torchaudio, model = m['torch'], m['torchaudio'], m['model']

    def fbank_of(path):
        wav, sr = torchaudio.load(path)
        wav = wav.float()
        if wav.dim() > 1:
            wav = wav.mean(dim=0, keepdim=True)
        if sr != 16000:
            wav = torchaudio.functional.resample(wav, sr, 16000)
        wav = wav * 32768.0
        feat = torchaudio.compliance.kaldi.fbank(wav, num_mel_bins=80, sample_frequency=16000, dither=0.0)
        feat = feat - feat.mean(dim=0, keepdim=True)
        if feat.shape[0] < 20:
            raise ValueError('音频太短（不到 0.2 秒有效帧）：' + os.path.basename(path))
        return feat.unsqueeze(0)

    def emb(path):
        with torch.no_grad():
            e = model(fbank_of(path))
        e = e.squeeze(0).float()
        return e / e.norm().clamp_min(1e-6)

    r = emb(params['ref'])
    scores = [{'gen': g, 'score': round(float(torch.dot(r, emb(a))), 4)}
              for g, a in zip(params['gens'], params['abs_gens'])]
    return {'ok': True, 'ref': params['ref'], 'scores': scores}


# ---------- DNSMOS（同 mos-score.py） ----------

def _load_mos():
    import numpy as np
    import librosa
    from speechmos import dnsmos
    return {'np': np, 'librosa': librosa, 'dnsmos': dnsmos}


def _mos_scores(m, r):
    if isinstance(r, dict):
        def pick(*keys):
            for k in keys:
                if k in r and r[k] is not None:
                    return r[k]
            raise ValueError('MOS 缺字段：' + keys[0])
        vals = {
            'sig': float(pick('sig_mos', 'sig')),
            'bak': float(pick('bak_mos', 'bak')),
            'ovr': float(pick('ovrl_mos', 'ovr_mos', 'ovr', 'ovrl')),
        }
        if any(k in r for k in ('p808_mos', 'p808')):
            vals['p808'] = float(pick('p808_mos', 'p808'))
    else:
        arr = m['np'].asarray(r).reshape(-1)
        if arr.size < 3:
            raise ValueError('MOS 结果不足 3 项')
        vals = {'sig': float(arr[0]), 'bak': float(arr[1]), 'ovr': float(arr[2])}
        if arr.size > 3:
            vals['p808'] = float(arr[3])
    out = {k: round(v, 3) for k, v in vals.items()}
    if not all(math.isfinite(v) for v in out.values()):
        raise ValueError('MOS 含无效数值')
    for short, long in (('sig', 'sig_mos'), ('bak', 'bak_mos'), ('ovr', 'ovrl_mos'), ('p808', 'p808_mos')):
        if short in out:
            out[long] = out[short]
    return out


def _run_mos(m, params):
    path = params['file']
    sr = 16000
    y, _ = m['librosa'].load(path, sr=sr, mono=True)
    if y.size < sr // 10:
        return [{'file': os.path.basename(path), 'ok': False}]
    # Bandlimited resampling may overshoot even for valid PCM. Scale only the analysis copy.
    y = y / max(1.0, float(m['np'].max(m['np'].abs(y))))
    r = m['dnsmos'].run(y, sr, return_df=False, verbose=False)
    s = _mos_scores(m, r)
    item = {'file': os.path.basename(path), 'ok': True}
    item.update(s)
    return [item]


REAL_OPS = {
    'eres': (_load_eres, _run_eres),
    'cam': (_load_cam, _run_cam),
    'mos': (_load_mos, _run_mos),
}


def _load_backend():
    path = os.environ.get('VOICE_WORKER_BACKEND')
    if not path:
        return None
    spec = importlib.util.spec_from_file_location('voice_worker_stub_backend', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Worker:
    def __init__(self):
        self.backend = _load_backend()
        self.models = {}

    def _prep(self, op, params):
        params = params or {}
        if op == 'mos':
            return {'file': _abs(str(params.get('file') or ''))}
        gens = [str(g) for g in (params.get('gens') or [])]
        return {
            'ref': _abs(str(params.get('ref') or '')),
            'gens': gens,
            'abs_gens': [_abs(g) for g in gens],
        }

    def handle(self, req):
        rid = req.get('id')
        op = req.get('op')
        try:
            if op == 'ping':
                return {'id': rid, 'ok': True, 'result': {'pong': True, 'pid': os.getpid(), 'loaded': sorted(self.models)}}
            if op not in REAL_OPS:
                raise ValueError('未知 op：' + str(op))
            params = self._prep(op, req.get('params'))
            if op not in self.models:
                if self.backend is not None:
                    self.models[op] = self.backend.load(op)
                else:
                    self.models[op] = REAL_OPS[op][0]()
            if self.backend is not None:
                result = self.backend.run(op, self.models[op], params)
            else:
                result = REAL_OPS[op][1](self.models[op], params)
            return {'id': rid, 'ok': True, 'result': result}
        except Exception as exc:
            return {'id': rid, 'ok': False, 'error': str(exc)}


def _write(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n')
    sys.stdout.flush()


def main():
    try:
        sys.stdin.reconfigure(encoding='utf-8')
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    try:
        default_idle = int(os.environ.get('VOICE_WORKER_IDLE_MS', '60000'))
    except ValueError:
        default_idle = 60000
    ap = argparse.ArgumentParser()
    ap.add_argument('--idle-ms', type=int, default=default_idle)
    args = ap.parse_args()
    idle = max(0.05, args.idle_ms / 1000.0)

    # 在主线程读 stdin，避免后台读操作长期持有输入锁，阻塞模型导入。
    worker = Worker()
    while True:
        alarm = threading.Timer(idle, os._exit, args=(0,))
        alarm.daemon = True
        alarm.start()
        try:
            line = sys.stdin.readline()
        finally:
            alarm.cancel()
        if not line:
            return 0
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise ValueError('请求不是对象')
        except Exception as exc:
            _write({'id': None, 'ok': False, 'error': 'JSON 解析失败：' + str(exc)})
            continue
        if req.get('op') == 'shutdown':
            _write({'id': req.get('id'), 'ok': True, 'result': {'bye': True}})
            return 0
        with redirect_stdout(sys.stderr):
            response = worker.handle(req)
        _write(response)


if __name__ == '__main__':
    sys.exit(main() or 0)

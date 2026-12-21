# 给 TTS 输出「补呼吸」：把真实 ASMR 里剪下来的气流样本，塞进合成音频的停顿处。
#
# 为什么必须做这一步：GPT-SoVITS 合成的是「一路连续的人声」，它不会换气。
# 真喘音频里 speechRatio 只有 0.35~0.5，也就是一半时间在呼吸、在咽口水、在喘；
# 合成音频 speechRatio 0.7 以上，听起来就是「一口气念到底的机器」。
# 参数调不出来这个东西 —— 不是精度问题，是模型根本没有「呼吸」这个事件。
#
# 做法：找出所有 ≥0.28 秒的停顿 → 挑一个真呼吸样本塞进去 → 按停顿长度拉伸对齐
#      → 整体过高通（去闷）、轻压限（贴耳感）。
#
# 用法：
#   python breath-inject.py <tts.wav> [--out 路径] [--breaths 目录] [--gain 1.0] [--lead]
#   --lead 表示开头也插一个（像先吸一口气再说），默认开
import argparse
import json
import os
import random
import subprocess
import sys
import wave

import numpy as np

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass

FFMPEG = os.environ.get('FFMPEG_PATH', 'E:/ffmpeg/ffmpeg.exe')
SR = 32000


def load(path):
    cmd = [FFMPEG, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-']
    raw = subprocess.run(cmd, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, check=False).stdout
    if not raw:
        return None
    return np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0


def save(path, x):
    pcm = (np.clip(x, -1.0, 1.0) * 32767.0).astype('<i2').tobytes()
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)


def rms_of(x):
    return float(np.sqrt((x ** 2).mean() + 1e-12))


def find_gaps(x, step=0.01):
    """返回所有 ≥0.28 秒的静默 (起帧, 止帧)。阈值按整体响度自适应。"""
    fl = int(SR * step)
    count = len(x) // fl
    if count < 4:
        return []
    r = np.array([rms_of(x[i * fl:(i + 1) * fl]) for i in range(count)])
    thr = max(float(np.percentile(r, 25)) * 0.55, float(r.max()) * 0.012, 2e-4)
    quiet = r < thr
    gaps = []
    i = 0
    while i < count:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j + 1 < count and quiet[j + 1]:
            j += 1
        if (j - i + 1) * step >= 0.28:
            gaps.append((i, j + 1))
        i = j + 1
    return gaps, thr


def fit(breath, want_len):
    """把呼吸样本拉伸/压缩到目标长度，两端淡入淡出。"""
    if len(breath) < 16:
        return np.zeros(want_len, dtype=np.float32)
    src_idx = np.linspace(0, len(breath) - 1, want_len)
    out = np.interp(src_idx, np.arange(len(breath)), breath).astype(np.float32)
    f = min(int(SR * 0.025), max(1, want_len // 4))
    out[:f] *= np.linspace(0, 1, f)
    out[-f:] *= np.linspace(1, 0, f)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--out', default='')
    ap.add_argument('--breaths', default='E:/qq-bridge/state/asmr/breaths')
    ap.add_argument('--gain', type=float, default=1.0)
    ap.add_argument('--lead', type=int, default=1)
    ap.add_argument('--seed', type=int, default=0)
    args = ap.parse_args()

    x = load(args.src)
    if x is None:
        print(json.dumps({'ok': False, 'error': 'decode failed'}, ensure_ascii=False))
        return
    pool = []
    if os.path.isdir(args.breaths):
        for name in sorted(os.listdir(args.breaths)):
            if name.lower().endswith('.wav'):
                b = load(os.path.join(args.breaths, name))
                if b is not None and len(b) > SR * 0.1:
                    pool.append(b)
    if not pool:
        print(json.dumps({'ok': False, 'error': 'no breath samples', 'dir': args.breaths}, ensure_ascii=False))
        return
    rng = random.Random(args.seed or None)
    gaps, thr = find_gaps(x)
    speech_rms = rms_of(x[x > 1e-3]) if (x > 1e-3).any() else 0.05
    # 呼吸音量：比人声低 ~12dB，太响会像有人在旁边喘（虽然那样也不是不行）
    target = max(speech_rms * 0.25, 0.004) * args.gain

    pieces = []
    cursor = 0
    placed = 0
    if args.lead and gaps:
        # 开头先吸一口气：插第一个停顿之前的一小段
        b = rng.choice(pool)
        want = int(SR * min(0.55, max(0.3, len(b) / SR)))
        br = fit(b, want) * (target / max(rms_of(b), 1e-6))
        pieces.append(br)
        placed += 1
        pad = np.zeros(int(SR * rng.uniform(0.02, 0.08)), dtype=np.float32)
        pieces.append(pad)

    for (i, j) in gaps:
        s = i * int(SR * 0.01)
        e = j * int(SR * 0.01)
        if s < cursor:
            continue
        pieces.append(x[cursor:s])
        seg = x[s:e]
        b = rng.choice(pool)
        # 塞进停顿的中间 60%，前后各留一点空气
        # 只占停顿的 30~50%：真人换气之后还会留一段真空，
        # 填满反而变成「一直在呼气」，比原来的机器味更假
        want = int(len(seg) * rng.uniform(0.30, 0.50))
        want = max(min(want, int(SR * 0.9)), int(SR * 0.18))
        # 不是每个停顿都换气：真人也有一半停顿是纯静默
        if rng.random() > 0.78:
            pieces.append(seg)
            cursor = e
            continue
        br = fit(b, want)
        br = br * (target / max(rms_of(b), 1e-6))
        head = (len(seg) - want) // 2
        tail = len(seg) - want - head
        pieces.append(np.zeros(head, dtype=np.float32))
        pieces.append(br)
        pieces.append(np.zeros(tail, dtype=np.float32))
        placed += 1
        cursor = e

    pieces.append(x[cursor:])
    out = np.concatenate(pieces) if pieces else x

    # 贴耳感：轻高通去闷 + 软压限（ASMR 都是近场，闷声会显得远）
    tmp = (args.out or args.src) + '.tmp.wav'
    save(tmp, out)
    final = args.out or args.src.replace('.wav', '-breath.wav')
    af = 'highpass=f=90,acompressor=threshold=0.09:ratio=3:attack=6:release=180,alimiter=limit=0.96'
    subprocess.run([FFMPEG, '-v', 'error', '-y', '-i', tmp, '-af', af, final], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), check=False)
    try:
        os.unlink(tmp)
    except OSError:
        pass

    y = load(final)
    print(json.dumps({
        'ok': True,
        'out': final,
        'placed': placed,
        'gaps': len(gaps),
        'seconds': round(len(y) / SR, 2) if y is not None else None,
        'speechRms': round(speech_rms, 4),
        'breathTarget': round(target, 4),
        'threshold': round(thr, 5),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()

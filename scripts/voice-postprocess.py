# 语音后处理合并链：breath -> wet -> loudnorm，一次解码、一次编码。
# 原先 breath-inject.py + wet-inject.py + 桥接里的 loudnorm 会各自 ffmpeg 解码/编码一遍，
# 既慢又二次压缩。现在统一到这一个脚本，并输出可审计的 metrics。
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
except Exception:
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


def find_gaps(x, step=0.01, min_gap=0.28):
    fl = int(SR * step)
    count = len(x) // fl
    if count < 4:
        return [], 0.0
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
        if (j - i + 1) * step >= min_gap:
            gaps.append((i, j + 1))
        i = j + 1
    return gaps, thr


def fit_breath(sample, want_len):
    if len(sample) < 16:
        return np.zeros(want_len, dtype=np.float32)
    src_idx = np.linspace(0, len(sample) - 1, want_len)
    out = np.interp(src_idx, np.arange(len(sample)), sample).astype(np.float32)
    f = min(int(SR * 0.025), max(1, want_len // 4))
    out[:f] *= np.linspace(0, 1, f)
    out[-f:] *= np.linspace(1, 0, f)
    return out


def fit_wet(sample, want_len):
    if len(sample) < 16:
        return np.zeros(want_len, dtype=np.float32)
    ratio = want_len / float(len(sample))
    if ratio > 1.35:
        want_len = int(len(sample) * 1.35)
    elif ratio < 0.65:
        want_len = int(len(sample) * 0.65)
    want_len = max(8, want_len)
    src_idx = np.linspace(0, len(sample) - 1, want_len)
    out = np.interp(src_idx, np.arange(len(sample)), sample).astype(np.float32)
    f = min(int(SR * 0.006), max(1, want_len // 4))
    out[:f] *= np.linspace(0, 1, f)
    out[-f:] *= np.linspace(1, 0, f)
    return out


def load_pool(dir_path, min_seconds):
    pool = []
    if not dir_path or not os.path.isdir(dir_path):
        return pool
    for name in sorted(os.listdir(dir_path)):
        if name.lower().endswith('.wav'):
            s = load(os.path.join(dir_path, name))
            if s is not None and len(s) > SR * min_seconds:
                pool.append(s)
    return pool


def _fade(s, ms=12):
    """两端各做一次余弦淡入淡出。

    原来呼吸是「零 → 呼吸 → 零」硬切进停顿的：拼接处一个采样点内从 0 跳到
    呼吸幅度，听起来就是「咔」的一声瞬态——这就是成品里夹着的那点杂音。
    """
    n = int(SR * ms / 1000)
    n = min(n, len(s) // 2)
    if n <= 1:
        return s
    w = np.linspace(0.0, 1.0, n, dtype=np.float32)
    s = s.astype(np.float32).copy()
    s[:n] *= w
    s[-n:] *= w[::-1]
    return s


def inject_breath(x, pool, gain, seed, max_n):
    if not pool:
        return x, 0, 0
    gaps, _ = find_gaps(x, min_gap=0.28)
    if not gaps:
        return x, 0, len(gaps)
    rng = random.Random(seed)
    # 默认不加开头 lead；只在停顿中间插，最多 max_n 处
    chosen = sorted(rng.sample(gaps, min(max_n, len(gaps))))
    speech_rms = rms_of(x[x > 1e-3]) if (x > 1e-3).any() else 0.05
    target = max(speech_rms * 0.22, 0.004) * gain
    pieces = []
    cursor = 0
    placed = 0
    for (i, j) in chosen:
        s = i * int(SR * 0.01)
        e = j * int(SR * 0.01)
        if s < cursor:
            continue
        pieces.append(x[cursor:s])
        seg = x[s:e]
        b = rng.choice(pool)
        want = int(len(seg) * rng.uniform(0.30, 0.50))
        want = max(min(want, int(SR * 0.9)), int(SR * 0.18))
        br = fit_breath(b, want) * (target / max(rms_of(b), 1e-6))
        br = _fade(br, 12)
        head = (len(seg) - want) // 2
        tail = len(seg) - want - head
        pieces.append(np.zeros(head, dtype=np.float32))
        pieces.append(br)
        pieces.append(np.zeros(tail, dtype=np.float32))
        cursor = e
        placed += 1
    pieces.append(x[cursor:])
    return (np.concatenate(pieces) if pieces else x), placed, len(gaps)


def inject_wet(x, pool, prob, gain, seed, max_n=2):
    if not pool:
        return x, 0, 0
    gaps, _ = find_gaps(x, min_gap=0.10)
    if len(gaps) <= 1:
        return x, 0, len(gaps)
    rng = random.Random(seed + 17)
    speech_rms = rms_of(x[x > 1e-3]) if (x > 1e-3).any() else 0.05
    target = max(speech_rms * 0.16, 0.003) * gain
    pieces = []
    cursor = 0
    placed = 0
    for gi, (i, j) in enumerate(gaps):
        s = i * int(SR * 0.01)
        e = j * int(SR * 0.01)
        if s < cursor:
            continue
        pieces.append(x[cursor:s])
        seg = x[s:e]
        if gi == 0 or placed >= max_n or rng.random() > prob:
            pieces.append(seg)
            cursor = e
            continue
        wet = rng.choice(pool)
        wet = fit_wet(wet, len(wet)) * (target / max(rms_of(wet), 1e-6))
        tail = int(SR * rng.uniform(0.01, 0.05))
        head = max(0, len(seg) - len(wet) - tail)
        pieces.append(np.zeros(head, dtype=np.float32))
        pieces.append(wet)
        pieces.append(np.zeros(min(tail, max(0, len(seg) - head - len(wet))), dtype=np.float32))
        cursor = e
        placed += 1
    pieces.append(x[cursor:])
    return (np.concatenate(pieces) if pieces else x), placed, len(gaps)


def finalize(x, out, breath, wet, loudnorm, bright=False, bright_gain=1.5):
    tmp = out + '.post.tmp.wav'
    save(tmp, x)
    af = []
    # 高通 140Hz：去掉低频隆隆声（原来 90 太松，底音就是从这漏出来的）
    if breath or wet or bright:
        af.append('highpass=f=140')
    # 7k 轻提亮（+1.5dB，宽 1.5 oct）：实测 >4k 占比 0.147 → 0.162，低频不动。
    # 原来成品高频只有参考音的三分之二，听着就「闷、不贴耳」；这一条只补空气感。
    if bright:
        af.append('equalizer=f=7000:width_type=o:width=1.5:g=%.1f' % float(bright_gain))
    # 【2026-11-20 修·底音】原来用 acompressor + 动态 loudnorm：
    #   压缩器把静音段底噪抬到阈值附近，动态 loudnorm 又整轨拉高约 10dB；
    #   实测成品底噪 -47.7dB，原始 TTS -62.3dB，凭空多 15dB 底音。
    # 改成「测 RMS → 固定增益 → 限幅」：只整体平移音量，不压缩，底噪同比平移不会被抬起来。
    if loudnorm:
        try:
            rms = float(np.sqrt(np.mean(np.square(x)) + 1e-12))
            rms_db = 20.0 * np.log10(max(rms, 1e-9))
            gain_db = max(-12.0, min(18.0, -20.0 - rms_db))
            af.append('volume=%.2fdB' % gain_db)
        except Exception:
            pass
    if breath or wet or bright:
        af.append('alimiter=limit=0.95')
    try:
        if af:
            subprocess.run([FFMPEG, '-v', 'error', '-y', '-i', tmp, '-af', ','.join(af), '-ar', '32000', '-ac', '1', '-c:a', 'pcm_s16le', out], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), check=True)
        else:
            os.replace(tmp, out)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--out', default='')
    ap.add_argument('--breath-dir', default='')
    ap.add_argument('--wet-dir', default='')
    ap.add_argument('--breath', action='store_true')
    ap.add_argument('--wet', action='store_true')
    ap.add_argument('--breath-gain', type=float, default=0.35)
    ap.add_argument('--breath-max', type=int, default=2)
    ap.add_argument('--wet-prob', type=float, default=0.15)
    ap.add_argument('--wet-gain', type=float, default=0.6)
    ap.add_argument('--bright', action='store_true')
    ap.add_argument('--bright-gain', type=float, default=1.5)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--no-loudnorm', action='store_true')
    args = ap.parse_args()

    x = load(args.src)
    if x is None:
        print(json.dumps({'ok': False, 'error': 'decode failed'}, ensure_ascii=False))
        return
    out = args.out or args.src
    bp = load_pool(args.breath_dir, 0.10) if args.breath else []
    wp = load_pool(args.wet_dir, 0.03) if args.wet else []
    placed_b = placed_w = 0
    gaps_b = gaps_w = 0
    if args.breath and bp:
        x, placed_b, gaps_b = inject_breath(x, bp, args.breath_gain, args.seed, args.breath_max)
    if args.wet and wp:
        x, placed_w, gaps_w = inject_wet(x, wp, args.wet_prob, args.wet_gain, args.seed)
    finalize(x, out, bool(args.breath and bp), bool(args.wet and wp), not args.no_loudnorm, bool(args.bright), float(args.bright_gain))
    y = load(out)
    print(json.dumps({
        'ok': True,
        'out': out,
        'breathSamples': len(bp),
        'wetSamples': len(wp),
        'breathPlaced': placed_b,
        'wetPlaced': placed_w,
        'breathGaps': gaps_b,
        'wetGaps': gaps_w,
        'seconds': round(len(y) / SR, 2) if y is not None else None,
        'speechRms': round(rms_of(x[x > 1e-3]) if (x > 1e-3).any() else 0.0, 4),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()

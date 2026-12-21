# 给 TTS 输出「掺水声」：把从真素材里剪出来的吮吸/口水音，按概率塞进停顿里。
#
# 和 breath-inject 的区别（不是只换了样本目录）：
#   · 呼吸**每个停顿都该有**（不换气就不像人），所以它默认填 78% 的停顿；
#     水声**偶尔来一下才自然**，天天「啵啵啵」比机器人还假 —— 默认只放 30%。
#   · 呼吸贴在停顿中间、时长拉到停顿的 30~50%；
#     水声贴**停顿末尾**（紧接下一个字），因为真人的水声是在换气/开口的瞬间出现的，
#     放中间会变成「先啵一声，然后愣住」。
#   · 水声更轻：约 -15dB（呼吸是 -12dB）。水声一响就必须是贴耳的细节，不是主体。
#
# 用法：
#   python wet-inject.py <tts.wav> [--out 路径] [--wet 目录] [--prob 0.3] [--gain 1.0] [--seed 0]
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


def find_gaps(x, step=0.01, min_gap=0.10):
    """≥min_gap 的静默段。水声要求的缝比呼吸短，所以默认 0.10 秒。"""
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


def fit(sample, want_len):
    """只做轻微伸缩（±35% 以内），水声拉太长会变成「呼噜」，不像水。"""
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--out', default='')
    ap.add_argument('--wet', default='E:/qq-bridge/state/asmr/wet')
    ap.add_argument('--prob', type=float, default=0.30, help='每个停顿放水声的概率')
    ap.add_argument('--gain', type=float, default=1.0)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--min-gap', type=float, default=0.10)
    args = ap.parse_args()

    x = load(args.src)
    if x is None:
        print(json.dumps({'ok': False, 'error': 'decode failed'}, ensure_ascii=False))
        return
    pool = []
    if os.path.isdir(args.wet):
        for name in sorted(os.listdir(args.wet)):
            if name.lower().endswith('.wav'):
                s = load(os.path.join(args.wet, name))
                if s is not None and len(s) > SR * 0.03:
                    pool.append(s)
    if not pool:
        print(json.dumps({'ok': False, 'error': 'no wet samples', 'dir': args.wet}, ensure_ascii=False))
        return

    rng = random.Random(args.seed or None)
    gaps, thr = find_gaps(x, min_gap=args.min_gap)
    speech_rms = rms_of(x[x > 1e-3]) if (x > 1e-3).any() else 0.05
    target = max(speech_rms * 0.18, 0.003) * args.gain   # 比呼吸再低一档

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
        # 开头那个停顿不放：一上来就「啵」很出戏
        if gi == 0 or rng.random() > args.prob:
            pieces.append(seg)
            cursor = e
            continue
        wet = rng.choice(pool)
        want = len(wet)
        wet = fit(wet, want) * (target / max(rms_of(wet), 1e-6))
        # 贴停顿末尾：紧接下一个字，像「……啵、嗯」
        tail = int(SR * rng.uniform(0.01, 0.05))
        head = max(0, len(seg) - len(wet) - tail)
        pieces.append(np.zeros(head, dtype=np.float32))
        pieces.append(wet)
        pieces.append(np.zeros(min(tail, max(0, len(seg) - head - len(wet))), dtype=np.float32))
        placed += 1
        cursor = e
    pieces.append(x[cursor:])
    out = np.concatenate(pieces) if pieces else x

    tmp = (args.out or args.src) + '.tmp.wav'
    save(tmp, out)
    final = args.out or args.src.replace('.wav', '-wet.wav')
    # 只做轻高通（去掉闷的低频），不上压缩：水声本来就是瞬态，压了就糊
    af = 'highpass=f=120'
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
        'wetTarget': round(target, 4),
        'threshold': round(thr, 5),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()

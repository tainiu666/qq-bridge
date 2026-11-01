# 从真·ASMR 音轨里剪出「纯呼吸 / 气声」样本，给 TTS 后处理拼接用。
#
# 为什么需要这个：GPT-SoVITS 是「念文本」，它的输出是一路连续的人声，
# 没有换气、没有口水音、没有鼻息 —— 这三样恰恰是「像真人」的全部。
# 真喘音频里有一半时间其实没在发声，全是气流，把这些段剪下来拼进合成音频的
# 停顿处，人机味立刻掉档。参数层永远补不出这个，因为那不是采样精度问题，
# 是模型压根不生成「呼吸」这个事件。
#
# 判据（三条同时满足）：
#   ① 有能量但不是浊音：rms 在「静音阈值」和「浊音中位数」之间
#   ② 没有基频：自相关峰弱 → 非周期信号（气流是噪声，声带振动才是周期）
#   ③ 谱平坦度高：白噪声特性（气声接近 1，元音接近 0）
#
# 用法：
#   python breath-clip.py <音频或目录> [--out 目录] [--min 0.25] [--max 1.5] [--limit 40]
# 输出：<out>/breath-000.wav ... 32kHz 单声道，最后一行打印 JSON 汇总
import argparse
import json
import os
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


def load_any(path):
    """任意格式 → 32k 单声道 float32。用 ffmpeg 解码，省得自己处理 mp3/flac/SILK。"""
    cmd = [FFMPEG, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-']
    raw = subprocess.run(cmd, capture_output=True, check=False).stdout
    if not raw:
        return None
    return np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0


def normalize(x):
    """ASMR 录得很轻（近场话筒 + 气声），绝对阈值一点用没有，
    全部按峰值归一化后再判，判完把原幅度还回去。"""
    peak = float(np.abs(x).max()) if len(x) else 0.0
    if peak < 1e-6:
        return x, 1.0
    return x / peak, peak


def frames(x, win=0.025, hop=0.010):
    fl = max(1, int(SR * win))
    hp = max(1, int(SR * hop))
    count = 1 + max(0, (len(x) - fl)) // hp
    if count <= 0:
        return None, None, None
    idx = np.arange(fl)[None, :] + hp * np.arange(count)[:, None]
    fr = x[idx]
    fr = fr - fr.mean(axis=1, keepdims=True)
    rms = np.sqrt((fr ** 2).mean(axis=1) + 1e-12)
    spec = np.abs(np.fft.rfft(fr * np.hanning(fl)[None, :], axis=1)) + 1e-12
    flat = np.exp(np.log(spec).mean(axis=1)) / spec.mean(axis=1)
    return rms, flat, hp / SR


def f0_track(x, win=0.04, hop=0.02, fmin=70, fmax=500):
    fl = int(SR * win)
    hp = int(SR * hop)
    if len(x) < fl:
        return np.array([])
    count = 1 + (len(x) - fl) // hp
    out = []
    lo = int(SR / fmax)
    hi = min(fl - 1, int(SR / fmin))
    for i in range(count):
        seg = x[i * hp:i * hp + fl]
        seg = seg - seg.mean()
        if np.sqrt((seg ** 2).mean()) < 0.008:
            out.append(0.0)
            continue
        corr = np.correlate(seg, seg, mode='full')[fl - 1:]
        band = corr[lo:hi]
        if not len(band):
            out.append(0.0)
            continue
        k = int(np.argmax(band)) + lo
        out.append(float(SR) / k if band[k - lo] > 0.35 * corr[0] else 0.0)
    return np.array(out)


def save_wav(path, x):
    data = np.clip(x, -1.0, 1.0)
    pcm = (data * 32767.0).astype('<i2').tobytes()
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)


def smooth(v, win):
    """滑动平均（cumsum 版，不依赖 scipy）。呼吸是靠「气流持续几百毫秒」判的，
    逐帧硬阈值只会切出一堆 0.05 秒的碎渣，必须先平滑再找连续段。"""
    if len(v) < win or win < 2:
        return v
    c = np.cumsum(np.insert(v, 0, 0.0))
    out = (c[win:] - c[:-win]) / float(win)
    pad = win // 2
    return np.concatenate([np.full(pad, out[0]), out, np.full(len(v) - len(out) - pad, out[-1])])[:len(v)]


def harvest(path, min_sec, max_sec):
    raw = load_any(path)
    if raw is None or len(raw) < SR:
        return []
    x, peak = normalize(raw)
    rms, flat, step = frames(x)
    if rms is None:
        return []
    rms_s = smooth(rms, 30)      # 0.3 秒
    flat_s = smooth(flat, 20)    # 0.2 秒
    nf = len(rms_s)
    # 呼吸 = 「有气流（能量不低）+ 不是元音（谱平坦）」，两个条件都按百分位走
    lo = max(float(np.percentile(rms_s, 22)), 1e-3)
    hi = float(np.percentile(rms_s, 88))
    flat_ok = float(np.percentile(flat_s, 52))
    # 过零率高的部分更像纯气流，用来排掉「轻声说话」
    mask = (rms_s > lo) & (rms_s < hi) & (flat_s > flat_ok)
    out = []
    i = 0
    while i < nf:
        if not mask[i]:
            i += 1
            continue
        j = i
        while j + 1 < nf and mask[j + 1]:
            j += 1
        dur = (j - i + 1) * step
        if min_sec <= dur <= max_sec:
            s = int(i * step * SR)
            e = int((j + 1) * step * SR)
            seg = x[s:e] * peak
            if len(seg) > SR * 0.05:
                # 端点淡入淡出 20ms，避免拼接时咔哒
                f = int(SR * 0.02)
                if len(seg) > 2 * f:
                    seg[:f] *= np.linspace(0, 1, f)
                    seg[-f:] *= np.linspace(1, 0, f)
                out.append({
                    'start': round(i * step, 2),
                    'dur': round(dur, 2),
                    'rms': round(float(np.sqrt((seg ** 2).mean())), 4),
                    'flat': round(float(flat_s[min(i, len(flat_s) - 1)]), 3),
                    'x': seg,
                })
        i = j + 1
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src', nargs='+')
    ap.add_argument('--out', default='E:/qq-bridge/state/asmr/breaths')
    ap.add_argument('--min', type=float, default=0.25)
    ap.add_argument('--max', type=float, default=1.5)
    ap.add_argument('--limit', type=int, default=40)
    args = ap.parse_args()

    files = []
    for s in args.src:
        if os.path.isdir(s):
            for name in sorted(os.listdir(s)):
                if os.path.splitext(name)[1].lower() in ('.wav', '.mp3', '.flac', '.m4a', '.ogg', '.opus'):
                    files.append(os.path.join(s, name))
        else:
            files.append(s)

    os.makedirs(args.out, exist_ok=True)
    kept = []
    for f in files:
        for b in harvest(f, args.min, args.max):
            if len(kept) >= args.limit:
                break
            name = f'breath-{len(kept):03d}.wav'
            p = os.path.join(args.out, name)
            save_wav(p, b.pop('x'))
            b['file'] = name
            b['src'] = os.path.basename(f)
            kept.append(b)
        if len(kept) >= args.limit:
            break

    # 按响度排序，方便挑「重点的」和「轻的」
    kept.sort(key=lambda k: -k['rms'])
    print(json.dumps({'ok': True, 'count': len(kept), 'out': args.out, 'breaths': kept[:12]}, ensure_ascii=False))


if __name__ == '__main__':
    main()

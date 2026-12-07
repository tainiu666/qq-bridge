# 把单声道语音渲染成「双耳」——给耳机听的左右差异。
#
# 为什么有用：GSV 合成的是单声道，左右一模一样，戴耳机时声源就"贴在脑袋里面"。
# 人脑判断"声音在外面"靠三样东西，单声道一样都没有：
#   ① ITD（双耳时间差）：声源偏离正前方时，两耳到达时间差最大约 0.66ms
#   ② ILD + 头部遮蔽：远耳被头挡住，高频先掉，所以远耳要衰减 + 低通
#   ③ 耳廓反射：耳甲腔的反射在 4~9kHz 挖出个人化凹陷，这是"前后/高低"的唯一线索
#
# 这个脚本做前两项 + 一个简化耳廓反射。**不是真 HRTF**：真 HRTF 要用实测数据库
# （MIT KEMAR / CIPIC，SOFA 格式）逐角度卷积，那需要 h5py；有需要再升级。
# 但 ITD+ILD 已经能把"贴在脑内"变成"在面前偏一点"，这是最划算的一步。
#
# 用法：
#   python binaural.py in.wav --out out.wav [--az 15] [--wet 目录] [--wet-mix 0.5] [--seed 0]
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
SR = 44100
HEAD_RADIUS = 0.0875      # 成人平均头半径(m)
SPEED_OF_SOUND = 343.0


def load_mono(path, sr=SR):
    cmd = [FFMPEG, '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(sr), '-']
    raw = subprocess.run(cmd, capture_output=True, check=False).stdout
    if not raw:
        return None
    return np.frombuffer(raw, dtype='<f4').copy()


def load_stereo(path, sr=SR):
    cmd = [FFMPEG, '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '2', '-ar', str(sr), '-']
    raw = subprocess.run(cmd, capture_output=True, check=False).stdout
    if not raw:
        return None
    return np.frombuffer(raw, dtype='<f4').reshape(-1, 2).copy()


def save_stereo(path, x):
    pcm = np.clip(x, -1.0, 1.0).astype('<f4').tobytes()
    with wave.open(path, 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(x, -1.0, 1.0) * 32767.0).astype('<i2').tobytes())


def frac_delay(x, delay_samples):
    """分数延迟（线性插值），比整数延迟少一点量化毛刺。"""
    if abs(delay_samples) < 1e-9:
        return x.copy()
    n = len(x)
    idx = np.arange(n) - delay_samples
    return np.interp(idx, np.arange(n), x, left=0.0, right=0.0).astype(np.float32)


def one_pole_lp(x, cutoff_hz):
    """一阶低通，用来模拟头部遮蔽（远耳高频先掉）。"""
    a = np.exp(-2.0 * np.pi * cutoff_hz / SR)
    y = np.empty_like(x)
    acc = 0.0
    for i in range(len(x)):
        acc = (1 - a) * x[i] + a * acc
        y[i] = acc
    return y


def render(mono, az_deg, gain_db=0.0):
    """把单声道渲染成 (N, 2)。az>0 表示声源偏右。"""
    th = np.deg2rad(max(-80.0, min(80.0, az_deg)))
    # Woodworth 模型：两耳时差
    itd = (HEAD_RADIUS / SPEED_OF_SOUND) * (th + np.sin(th))   # 秒；正数=右耳先到
    d_right = -itd * SR
    d_left = itd * SR
    L = frac_delay(mono, d_left)
    R = frac_delay(mono, d_right)

    # ILD：远耳衰减 + 头部遮蔽低通
    near = max(0.0, abs(np.sin(th)))
    far_gain = 10 ** (-2.5 * near / 20.0)          # 最多 -2.5dB
    if th > 0:                                      # 偏右 → 左耳是远耳
        L = one_pole_lp(L, 1800.0) * far_gain
        R = R * 1.0
    elif th < 0:
        R = one_pole_lp(R, 1800.0) * far_gain
        L = L * 1.0

    # 耳廓反射：几个短的衰减拷贝，制造"外面"的质感（同侧更强）
    def pinna(x, strength):
        out = x.copy()
        for delay_ms, atten in ((0.20, -7.0), (0.42, -11.0), (0.71, -14.0)):
            d = delay_ms / 1000.0 * SR
            out += frac_delay(x, d) * (10 ** (atten / 20.0)) * strength
        return out

    L = pinna(L, 1.0 if th <= 0 else 0.6)
    R = pinna(R, 1.0 if th >= 0 else 0.6)

    g = 10 ** (gain_db / 20.0)
    out = np.stack([L * g, R * g], axis=1).astype(np.float32)
    peak = float(np.abs(out).max()) or 1.0
    if peak > 0.98:
        out *= 0.98 / peak
    return out


def find_gaps(stereo, step=0.01, min_gap=0.10):
    mono = stereo.mean(axis=1)
    fl = int(SR * step)
    count = len(mono) // fl
    r = np.array([float(np.sqrt((mono[i * fl:(i + 1) * fl] ** 2).mean() + 1e-12)) for i in range(count)])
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
    return gaps


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--out', default='')
    ap.add_argument('--az', type=float, default=15.0, help='声源方位角（度），正=偏右')
    ap.add_argument('--wet', default='', help='水声样本目录（立体声原样贴回，保住真实双耳差异）')
    ap.add_argument('--wet-mix', type=float, default=0.5, help='每个停顿贴水声的概率')
    ap.add_argument('--wet-gain', type=float, default=1.0)
    ap.add_argument('--seed', type=int, default=0)
    args = ap.parse_args()

    mono = load_mono(args.src)
    if mono is None:
        print(json.dumps({'ok': False, 'error': 'decode failed'}, ensure_ascii=False))
        return
    out = render(mono, args.az)

    placed = 0
    if args.wet and os.path.isdir(args.wet):
        rng = random.Random(args.seed or None)
        pool = []
        for name in sorted(os.listdir(args.wet)):
            if name.lower().endswith('.wav'):
                s = load_stereo(os.path.join(args.wet, name))
                if s is not None and len(s) > SR * 0.03:
                    pool.append(s)
        if pool:
            speech_rms = float(np.sqrt((out ** 2).mean() + 1e-12))
            for (i, j) in find_gaps(out):
                if rng.random() > args.wet_mix:
                    continue
                s = i * int(SR * 0.01)
                e = j * int(SR * 0.01)
                wet = rng.choice(pool)
                # 水声保持它自己的左右差异，只按音量混进去 —— 这正是「真双耳」的部分
                target = speech_rms * 0.18 * args.wet_gain
                cur = float(np.sqrt((wet ** 2).mean() + 1e-12))
                wet = wet * (target / max(cur, 1e-9))
                n = min(len(wet), e - s)
                if n <= 8:
                    continue
                out[e - n:e, :] += wet[-n:, :]
                placed += 1

    dst = args.out or args.src.replace('.wav', '-binaural.wav')
    save_stereo(dst, out)

    L, R = out[:, 0], out[:, 1]
    M = (L + R) / 2.0
    S = (L - R) / 2.0
    corr = float(np.corrcoef(L, R)[0, 1])
    sm = float(np.sqrt((S ** 2).mean()) / max(np.sqrt((M ** 2).mean()), 1e-9))
    print(json.dumps({
        'ok': True, 'out': dst, 'seconds': round(len(out) / SR, 2),
        'azimuth': args.az, 'wetPlaced': placed,
        'corr': round(corr, 3), 'sideMid': round(sm, 3),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()

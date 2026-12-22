import sys, json, math
import numpy as np
import librosa
from speechmos import dnsmos

def _mos_scores(r):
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
        arr = np.asarray(r).reshape(-1)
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

def score(path):
    sr = 16000
    y, _ = librosa.load(path, sr=sr, mono=True)
    if y.size < sr // 10:
        return None
    y = y / max(1.0, float(np.max(np.abs(y))))
    r = dnsmos.run(y, sr, return_df=False, verbose=False)
    return _mos_scores(r)

out = []
for p in sys.argv[1:]:
    try:
        s = score(p)
        out.append({'file': p.replace(chr(92), '/').split('/')[-1], 'ok': bool(s), **(s or {})})
    except Exception as e:
        out.append({'file': p, 'ok': False, 'err': str(e)[:120]})
print(json.dumps(out, ensure_ascii=False))

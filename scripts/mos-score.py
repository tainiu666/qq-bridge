import sys, json
import numpy as np
import librosa
from speechmos import dnsmos

def score(path):
    sr = 16000
    y, _ = librosa.load(path, sr=sr, mono=True)
    if y.size < sr // 10:
        return None
    y = y / max(1.0, float(np.max(np.abs(y))))
    r = dnsmos.run(y, sr, return_df=False, verbose=False)
    if isinstance(r, dict):
        vals = r
    else:
        arr = np.asarray(r).reshape(-1)
        vals = {'sig': float(arr[0]), 'bak': float(arr[1]), 'ovr': float(arr[2])}
    return {k: round(float(v), 3) for k, v in vals.items()}

out = []
for p in sys.argv[1:]:
    try:
        s = score(p)
        out.append({'file': p.replace(chr(92), '/').split('/')[-1], 'ok': bool(s), **(s or {})})
    except Exception as e:
        out.append({'file': p, 'err': str(e)[:120]})
print(json.dumps(out, ensure_ascii=False))

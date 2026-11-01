import json
import sys

# Windows 管道默认走 cp936，中文会被解码成乱码；这里强制 utf-8 收发
try:
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass

from funasr import AutoModel

DEV = sys.argv[1] if len(sys.argv) > 1 else 'cuda'


def load(dev):
    return AutoModel(model='paraformer-zh', vad_model='fsmn-vad', punc_model='ct-punc', device=dev, disable_update=True)


def fmt(r, sentence):
    out = []
    for it in r:
        if sentence:
            for s in (it.get('sentence_info') or []):
                out.append({'s': round(s['start'] / 1000.0, 2), 'e': round(s['end'] / 1000.0, 2), 't': (s.get('text') or '').replace(' ', '')})
        else:
            out.append({'s': 0, 'e': 0, 't': (it.get('text') or '').replace(' ', '')})
    return out


model = None
try:
    model = load(DEV)
except Exception as e:  # noqa: BLE001
    print('CUDA_REQUIRED ' + str(e)[:200], flush=True)
    sys.exit(2)

print('READY ' + DEV, flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:  # noqa: BLE001
        print(json.dumps({'ok': False, 'error': 'BAD_JSON'}), flush=True)
        continue
    try:
        r = model.generate(input=req.get('audio'), batch_size_s=60, sentence_timestamp=bool(req.get('sentence')))
        print(json.dumps({'ok': True, 'out': fmt(r, bool(req.get('sentence')))}, ensure_ascii=False), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({'ok': False, 'error': str(e)[:300]}, ensure_ascii=False), flush=True)

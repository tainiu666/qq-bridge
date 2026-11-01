import argparse, json
from funasr import AutoModel

ap = argparse.ArgumentParser()
ap.add_argument('--audio', required=True)
ap.add_argument('--out', required=True)
ap.add_argument('--sentence', action='store_true')
ap.add_argument('--device', default='cuda')
a = ap.parse_args()

def load(dev):
    return AutoModel(model='paraformer-zh', vad_model='fsmn-vad', punc_model='ct-punc', device=dev, disable_update=True)

try:
    m = load(a.device)
    r = m.generate(input=a.audio, batch_size_s=60, sentence_timestamp=bool(a.sentence))
except Exception as e:
    print('CUDA_FAIL ' + str(e)[:200], flush=True)
    raise SystemExit(2)

out = []
for it in r:
    if a.sentence:
        for s in (it.get('sentence_info') or []):
            out.append({'s': round(s['start'] / 1000.0, 2), 'e': round(s['end'] / 1000.0, 2), 't': (s.get('text') or '').replace(' ', '')})
    else:
        out.append({'s': 0, 'e': 0, 't': (it.get('text') or '').replace(' ', '')})
json.dump(out, open(a.out, 'w', encoding='utf8'), ensure_ascii=False)
print('OK', len(out))
import sys, json, io
from faster_whisper import WhisperModel
path, model_dir, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
model = WhisperModel(model_dir, device='cpu', compute_type='int8')
segs, info = model.transcribe(path, language='ja', beam_size=5, vad_filter=True)
out = []
for s in segs:
    out.append({'s': round(s.start, 2), 'e': round(s.end, 2), 't': s.text.strip()})
with io.open(out_path, 'w', encoding='utf-8') as f:
    f.write(json.dumps({'lang': info.language, 'segments': out, 'text': ''.join(x['t'] for x in out)}, ensure_ascii=False))
print('WROTE ' + out_path)

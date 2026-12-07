import sys, json, io
from faster_whisper import WhisperModel
path, out_path = sys.argv[1], sys.argv[2]
lang = sys.argv[3] if len(sys.argv) > 3 else 'zh'
model_dir = sys.argv[4] if len(sys.argv) > 4 else 'E:/qq-bridge/state/whisper-small'
model = WhisperModel(model_dir, device='cpu', compute_type='int8')
segs, info = model.transcribe(path, language=lang, beam_size=5, vad_filter=True)
out = [{'s': round(s.start, 2), 'e': round(s.end, 2), 't': s.text.strip()} for s in segs]
with io.open(out_path, 'w', encoding='utf-8') as f:
    f.write(json.dumps({'lang': info.language, 'segments': out, 'text': ''.join(x['t'] for x in out)}, ensure_ascii=False))
print('WROTE ' + out_path)

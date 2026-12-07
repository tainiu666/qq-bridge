import sys, os, json, argparse
ap = argparse.ArgumentParser()
ap.add_argument('--ref', required=True)
ap.add_argument('--gen', nargs='+', required=True)
ap.add_argument('--half', action='store_true')
a = ap.parse_args()
a.ref = os.path.abspath(a.ref)
a.gen = [os.path.abspath(g) for g in a.gen]
ROOT = 'F:/tts/GPT-SoVITS-main'
os.chdir(ROOT)
sys.path.insert(0, ROOT)
sys.path.insert(0, ROOT + '/GPT_SoVITS')
import torch, torchaudio
torch.set_grad_enabled(False)
from sv import SV

DEV = 'cuda' if torch.cuda.is_available() else 'cpu'
sv = SV(DEV, a.half)

def emb(p):
    wav, sr = torchaudio.load(p)
    wav = wav.mean(0, keepdim=True) if wav.shape[0] > 1 else wav[:1]
    if sr != 16000:
        wav = torchaudio.functional.resample(wav, sr, 16000)
    w = wav[0].to(DEV)
    if a.half:
        w = w.half()
    e = sv.compute_embedding3(w.unsqueeze(0)).reshape(-1).float()
    return e / (e.norm() + 1e-9)

r = emb(a.ref)
out = [{'file': os.path.basename(g), 'sim': round(float(torch.dot(r, emb(g))), 4)} for g in a.gen]
print(json.dumps(out, ensure_ascii=False))

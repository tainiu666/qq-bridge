import sys, os, yaml, torch, numpy as np, librosa, soundfile as sf
ROOT = 'F:/tts/GPT-SoVITS-main/tools/uvr5'
os.chdir(ROOT)
sys.path.insert(0, ROOT)
from bsroformer import Roformer_Loader
from bs_roformer.mel_band_roformer import MelBandRoformer
from safetensors.torch import load_file
MDIR = ROOT + '/uvr5_weights/mbr_kj'
INP = 'E:/qq-bridge/audio/sep-test/slice.wav'
OUT_V = 'E:/qq-bridge/audio/sep-test/roformer/vocals'
OUT_O = 'E:/qq-bridge/audio/sep-test/roformer/other'
os.makedirs(OUT_V, exist_ok=True); os.makedirs(OUT_O, exist_ok=True)
cfg = yaml.load(open(MDIR + '/config.yaml', 'r', encoding='utf-8'), Loader=yaml.FullLoader)
model = MelBandRoformer(**dict(cfg['model']))
model.load_state_dict(load_file(MDIR + '/model.safetensors'))
model = model.to('cuda').eval()
class Ctx: pass
ctx = Ctx(); ctx.config = cfg; ctx.is_half = False
sr = cfg['audio'].get('sample_rate', 44100)
mix, _ = librosa.load(INP, sr=sr, mono=False)
res = Roformer_Loader.demix_track(ctx, model, torch.tensor(mix, dtype=torch.float32), 'cuda')
if isinstance(res, dict):
    voc = np.asarray(res.get('vocals', list(res.values())[0]), dtype=np.float32)
else:
    voc = np.asarray(res, dtype=np.float32)
if voc.ndim == 3:
    voc = voc[0]
mix2 = np.asarray(mix, dtype=np.float32)
if mix2.ndim == 1:
    mix2 = mix2[None, :]
oth = mix2 - voc
to_save = lambda a: a.T if a.ndim == 2 else a
sf.write(OUT_V + '/slice_vocals.wav', to_save(voc), sr)
sf.write(OUT_O + '/slice_other.wav', to_save(oth), sr)
print('ROFORMER_OK voc=' + str(voc.shape) + ' oth=' + str(oth.shape))

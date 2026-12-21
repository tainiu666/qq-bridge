"""Shortlist pause-bounded speech from a local isolated vocal stem."""
import os
os.environ.update(CUDA_VISIBLE_DEVICES="-1", HF_HUB_OFFLINE="1", OMP_NUM_THREADS="4", MKL_NUM_THREADS="4")
import sys, json, runpy, hashlib
from pathlib import Path
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[2]).resolve()
out.mkdir(parents=True, exist_ok=True)
src = Path(sys.argv[1]).resolve()
names = ['cute77','cute77-soft']
# Never reuse old measurements with a different recording, anchor or scan algorithm.
def digest(p):
    with p.open('rb') as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024*1024), b''):
            h.update(chunk)
        return h.hexdigest()

inputs = [src, Path(__file__)] + [root/'state/voices'/name/file for name in names for file in ('ref.wav','ref.json')]
stamp = out/'inputs.json'
identity = [digest(p) for p in inputs]
if stamp.exists():
    if json.loads(stamp.read_text(encoding='utf8')) != identity:
        raise RuntimeError('Scan inputs changed. Choose a new batch.')
elif any(out.iterdir()):
    raise RuntimeError('Use an empty scan directory.')
else:
    stamp.write_text(json.dumps(identity), encoding='utf8')

def load(p):
    x, rate = sf.read(p, dtype='float32', always_2d=True)
    return resample_poly(x.mean(axis=1), 16000, rate)

def levels(x):
    return 10*np.log10(1e-10+(x[:len(x)//320*320].reshape(-1,320)**2).mean(axis=1))

def features(x):
    db=levels(x)
    frames=np.lib.stride_tricks.sliding_window_view(x,640)[::480]
    frames=frames[np.std(frames,axis=1)>0.008]
    if not len(frames): return None
    corr=np.fft.irfft(abs(np.fft.rfft(frames,1280))**2)
    lag=corr[:,36:160].argmax(axis=1)+36
    mask=corr[np.arange(len(lag)),lag]>corr[:,0]*0.42
    if mask.sum()<25: return None
    return dict(f0=round(float(np.median(16000/lag[mask])),1),
        rms=round(float(np.median(db[db>-42])),2), voiced=round(float((db>-42).mean()),3),
        clip=float((abs(x)>.99).mean()))

anchors={}
for name in names:
    d=root/'state/voices'/name
    anchors[name]=dict(**features(load(d/'ref.wav')),cps=json.loads((d/'ref.json').read_text(encoding='utf8'))['refCps'])
print('anchors',anchors,flush=True)
x=load(src)
db=levels(x)
quiet=np.flatnonzero(db<-48)
pauses=[int(np.median(g)) for g in np.split(quiet,np.flatnonzero(np.diff(quiet)>1)+1) if len(g)>=5]
candidates=[]
for i,a in enumerate(pauses):
    for b in pauses[i+1:]:
        if b-a>477: break
        if b-a<315 or any(a/50<end and b/50>start for start,end in [(765,779),(1096,1110)]):continue
        seg=db[a:b]
        if (seg>-42).mean()<0.76 or np.convolve((seg<-45).astype(int),np.ones(28),'valid').max()>=27:continue
        y=x[a*320:b*320]
        f=features(y)
        if not f or f['clip']>.001: continue
        candidates.append(dict(start=a/50,end=b/50,**f))
print('windows',len(candidates),flush=True)
chosen=[]
for n in range(8):
    for k,anchor in anchors.items():
        valid=[c for c in candidates if all(c['end']<p['start']-1 or c['start']>p['end']+1 for p in chosen)]
        if not valid: continue
        c=min(valid,key=lambda r:abs(r['f0']/anchor['f0']-1)+0.5*(1-r['voiced'])+0.015*abs(r['end']-r['start']-8.4))
        s=x[round(c['start']*16000):round(c['end']*16000)]
        s=s*min(0.9/max(abs(s)),0.10/np.std(s))
        c=dict(c,id=len(chosen),target=k,**{ 'rms':features(s)['rms'] })
        sf.write(out/(str(c['id'])+'.wav'),resample_poly(s,2,1),32000)
        chosen.append(c)
(out/'windows.json').write_text(json.dumps(dict(anchors=anchors,chosen=chosen)),encoding='utf8')
from faster_whisper import WhisperModel
model=WhisperModel(str(root/'state/whisper-small'),device='cpu',compute_type='int8',cpu_threads=4)
worker=runpy.run_path(str(root/'scripts/voice-worker.py'))['Worker']()
def call(op,params):
    r=worker.handle(dict(id=1,op=op,params=params))
    if not r['ok']:raise RuntimeError(r['error'])
    return r['result']
for c in chosen:
    file=str(out/(str(c['id'])+'.wav'))
    dest=out/(str(c['id'])+'.json')
    if dest.exists():continue
    segments,_=model.transcribe(file,language='zh',beam_size=5,condition_on_previous_text=False,initial_prompt='以下是普通话简体中文。')
    text=''.join(s.text for s in segments).strip()
    params=dict(ref=str(root/'state/voices'/c['target']/'ref.wav'),gens=[file])
    c.update(text=text,cps=round(sum(ch.isalnum() for ch in text)/(c['end']-c['start']),2),
        eres=call('eres',params)[0]['sim'],cam=call('cam',params)['scores'][0]['score'],
        mos=call('mos',dict(file=file))[0]['ovrl_mos'])
    dest.write_text(json.dumps(c,ensure_ascii=False),encoding='utf8')
    print(c['id'],c['start'],c['eres'],c['cam'],c['mos'],c['cps'],flush=True)

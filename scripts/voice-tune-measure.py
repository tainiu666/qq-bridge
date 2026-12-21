"""Local CPU measurement. Resume completed rows, never upload audio."""
import json
import os
import re
import runpy
import sys
import time
import unicodedata
from pathlib import Path

os.environ.update(CUDA_VISIBLE_DEVICES="-1", HF_HUB_OFFLINE="1", OMP_NUM_THREADS="4", MKL_NUM_THREADS="4")
from faster_whisper import WhisperModel

root = Path(__file__).resolve().parents[1]
if not re.fullmatch("[A-Za-z0-9_-]+", sys.argv[1]):
    raise ValueError("invalid batch")
out = root / "state" / "voice-tuning" / sys.argv[1]
jobs = json.loads((out / "manifest.json").read_text(encoding="utf8"))
worker = runpy.run_path(str(root / "scripts" / "voice-worker.py"))["Worker"]()
asr = WhisperModel(str(root / "state" / "whisper-small"), device="cpu", compute_type="int8", cpu_threads=4)

def coverage(ref, hyp):
    def clean(s):
        return "".join(c for c in unicodedata.normalize("NFKC", s) if c.isalnum())
    a, b = clean(ref), clean(hyp)
    dp = [0] * (len(b)+1)
    for x in a:
        prev = 0
        for i, y in enumerate(b, 1):
            prev, dp[i] = dp[i], prev+1 if x == y else max(dp[i-1], dp[i])
    return round(dp[-1] / max(1, len(a), len(b)), 4)

def call(op, params):
    r = worker.handle({"id":1, "op":op, "params": params})
    if not r["ok"]:
        raise RuntimeError(r["error"])
    return r["result"]

for i, job in enumerate(jobs):
    dest = out / f"{i}.metrics.json"
    if dest.exists():
        continue
    review = out / f"{i}.json"
    deadline = time.monotonic() + 180
    while not review.exists() and time.monotonic() < deadline:
        time.sleep(1)
    if not review.exists():
        raise RuntimeError(f"missing {i}")
    quality = json.loads(review.read_text(encoding="utf8"))
    if not quality["ok"] and quality["metrics"].get("duration", 0) < 0.3:
        dest.write_text(json.dumps(dict(ok=False,heard="",reason="too_short")),encoding="utf8")
        continue
    file = str(out / f"{i}.wav")
    ref = root / "state" / "voices" / job["name"] / "ref.wav"
    params = {"ref":str(ref),"gens":[file]}
    eres = call("eres",params)[0]["sim"]
    cam = call("cam",params)["scores"][0]["score"]
    mos = call("mos",{"file":file})[0]["ovrl_mos"]
    segs, _ = asr.transcribe(file, language=job["lang"], beam_size=5, condition_on_previous_text=False)
    heard = "".join(s.text for s in segs)
    result = dict(eres=eres, cam=cam, mos=mos, coverage=coverage(job["text"],heard),
                  ok=json.loads(review.read_text(encoding="utf8"))["ok"], heard=heard)
    temp = dest.with_suffix(".part")
    temp.write_text(json.dumps(result,ensure_ascii=False),encoding="utf8")
    temp.replace(dest)
    print(i,eres,cam,mos,result["coverage"],result["ok"],flush=True)

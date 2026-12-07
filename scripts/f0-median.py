#!/usr/bin/env python
"""打印音频的中位基频（只统计发声帧），给唱歌做音域匹配。"""
import json
import sys

import numpy as np

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "usage: f0-median.py <wav>"}))
        return
    try:
        import librosa
        y, sr = librosa.load(sys.argv[1], sr=22050, mono=True)
        if len(y) > sr * 60:
            y = y[: sr * 60]
        f0, _, _ = librosa.pyin(
            y, fmin=float(librosa.note_to_hz("C2")), fmax=1100.0, sr=sr,
            frame_length=2048, hop_length=512, fill_na=np.nan,
        )
        vals = f0[np.isfinite(f0)]
        if len(vals) == 0:
            print(json.dumps({"ok": False, "error": "no voiced frames"}))
            return
        print(json.dumps({"ok": True, "medianHz": round(float(np.median(vals)), 1), "frames": int(len(vals))}))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(e)[:200]}))


if __name__ == "__main__":
    main()

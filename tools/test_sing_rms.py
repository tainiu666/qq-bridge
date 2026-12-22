import importlib.util
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("sing_review", ROOT / "scripts" / "sing-review.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
rms_frames = mod.rms_frames


def reference(y, frame=1024, hop=256):
    if len(y) < frame:
        return np.zeros(1, dtype=np.float32)
    n = 1 + (len(y) - frame) // hop
    idx = np.arange(frame)[None, :] + hop * np.arange(n)[:, None]
    frames = y[idx]
    return np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)


def main():
    rng = np.random.default_rng(0)
    lengths = [0, 1, 1023, 1024, 1025, 1024 + 256 * 3, 1024 + 256 * 1200 + 7]
    for length in lengths:
        y = (rng.standard_normal(length) * 0.3).astype(np.float32)
        ref = reference(y)
        for chunk in (1, 7, 512, 100000):
            got = rms_frames(y, chunk=chunk)
            assert got.dtype == ref.dtype == np.float32, (length, chunk, got.dtype)
            assert got.shape == ref.shape, (length, chunk, got.shape, ref.shape)
            assert np.array_equal(got, ref), (length, chunk)
        assert np.array_equal(rms_frames(y, frame=256, hop=64, chunk=3),
                              reference(y, frame=256, hop=64)), length
    y = np.full(4096, 0.25, dtype=np.float32)
    assert np.array_equal(rms_frames(y), reference(y))
    print("sing-review rms_frames chunked OK")


if __name__ == "__main__":
    main()

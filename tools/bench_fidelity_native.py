"""Build and check the optional SSIM kernel locally. Never install a slower candidate."""
import argparse
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter

import numpy as np
import fidelity_check as fc


def compare(library, rounds):
    fn = fc.load_ssim(library)
    if not fn:
        raise RuntimeError("missing SSIM library or incompatible ABI")
    rng = np.random.default_rng(82)
    for shape in [(4, 4), (9, 17), (256, 256), (513, 769), (1024, 1024)]:
        a, b = rng.integers(0, 256, (2, *shape)).astype(np.float64)
        if shape == (256, 256):
            a.fill(255)
            b.fill(0)
        result = np.empty_like(a)
        if fn(a, b, result, *shape):
            raise RuntimeError(f"kernel rejected {shape}")
        np.testing.assert_array_equal(result, fc.numpy_ssim_map(a, b))
    rgb_fn = fc.load_rgb(library)
    if not rgb_fn:
        raise RuntimeError("missing native RGB kernel")
    fc.load_rgb = lambda: rgb_fn
    image = fc.Image.fromarray(rng.integers(0, 256, (1024, 1024, 3), dtype=np.uint8))
    rgb_times = [[], []]
    for i in range(rounds):
        for j in (0, 1):
            os.environ["QQB_NATIVE_SSIM"] = str(j)
            start = perf_counter()
            stats = fc.color_stats(image, image.size)
            rgb_times[j].append((perf_counter() - start) * 1000)
            if j == 0:
                expected = stats
            else:
                for key in ("mean", "sat"):
                    np.testing.assert_array_equal(stats[key], expected[key])
    py_ms, rs_ms = map(median, rgb_times)
    print(f"1024x1024 RGB numpy={py_ms:.2f}ms native={rs_ms:.2f}ms")
    if rs_ms > py_ms * 0.7:
        raise RuntimeError("RGB saving below 30%")
    # Exercise the complete dispatcher including allocation and ctypes for every call.
    fc.load_ssim = lambda: fn
    os.environ["QQB_NATIVE_SSIM"] = "1"
    timings = [[], []]
    for i in range(rounds):
        for j in (i % 2, 1 - i % 2):
            start = perf_counter()
            out = (fc.numpy_ssim_map, fc.ssim_map)[j](a, b)
            timings[j].append((perf_counter() - start) * 1000)
            np.testing.assert_array_equal(result, out)
    baseline, native = map(median, timings)
    print(f"1024x1024 SSIM numpy={baseline:.2f}ms native={native:.2f}ms")
    if native > baseline * 0.7:
        raise RuntimeError("native saving below 30%")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--check", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check:
        compare(args.check, 3)
    else:
        dest = fc.SSIM_LIB
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            lib = Path(tmp) / dest.name
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.run(["rustc", "-O", "--edition=2021", "--crate-type=cdylib",
                            fc.NATIVE_DIR / "ssim.rs", "-o", lib], check=True, creationflags=flags)
            # Exit the validation process before replacing a DLL on Windows.
            checked = subprocess.run([sys.executable, "-B", __file__, "--check", lib],
                                     stdout=subprocess.PIPE, text=True, check=True, creationflags=flags)
            print(checked.stdout.strip())
            if args.install:
                os.replace(lib, dest)

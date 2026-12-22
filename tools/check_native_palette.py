"""Offline differential test. No real wardrobe files or persistent indexes."""
import io
import os
from pathlib import Path
import random
import struct
import sys
import time
from threading import Timer
import subprocess
import tempfile

from PIL import Image

BINARY = Path(__file__).resolve().parents[1] / "native/qq-perf/target/release" / (
    "qq-perf.exe" if os.name == "nt" else "qq-perf")


def frame(image):
    raw = image.convert("RGB").resize((64, 96), Image.Resampling.BILINEAR).tobytes()
    return struct.pack(">BI", 2, len(raw)) + raw


def unpack(stream):
    size, = struct.unpack(">I", stream.read(4))
    assert size <= 128
    data = stream.read(size)
    assert len(data) == size
    result = []
    for entry in data.decode("ascii").split(",") if data else []:
        color, count, total = entry.split(":")
        result.append((color, round(int(count) / int(total), 3)))
    return result


def samples():
    rng = random.Random(957)
    yield Image.new("RGB", (64, 96), "white")
    for n in range(1, 33):
        colors = [rng.randbytes(3) for _ in range(n)]
        yield Image.frombytes("RGB", (64, 96), b"".join(rng.choice(colors) for _ in range(6144)))
    yield Image.frombytes("RGB", (128, 192), rng.randbytes(128 * 192 * 3))


def check(palette):
    images = list(samples())
    output = subprocess.run([BINARY], input=b"".join(map(frame, images)),
                            stdout=subprocess.PIPE, timeout=15, check=True)
    stream = io.BytesIO(output.stdout)
    for i, image in enumerate(images):
        actual = unpack(stream)
        expected = [(c, r) for c, r, _ in palette(image)]
        assert actual == expected, (i, expected, actual)
    assert not stream.read()
    print("palette samples matched", len(images))


def check_worker(palette, label):
    from native_palette import NativePalette, decode
    for packet in (b"#123456:0:0", b"#123456:2:1", b"#112233:3:4,#223344:2:4", b"junk"):
        try:
            decode(packet, 6144, label)
        except ValueError:
            continue
        raise AssertionError("invalid bucket accepted")
    worker = NativePalette(label, "native")
    try:
        for i, im in enumerate(samples()):
            for hair in (False, True):
                expected = palette(im, 0, 0.34 if hair else 1)
                actual = worker.compute(im, hair, lambda: None)
                assert actual == expected, (i, hair, actual, expected)
        assert worker.calls == 68
        stats = worker.snapshot()
        assert stats["starts"] == 1 and stats["exchanges"] == 69
        assert stats["cold_ms"] > 0 and stats["pipe_ms"] > 0
        assert stats["timeouts"] == stats["fallbacks"] == 0
        for im in samples():
            pair = worker.compute_pair(im, lambda: None)
            assert pair == (palette(im), palette(im, 0, 0.34))
        assert worker.calls == 136 and worker.snapshot()["exchanges"] == 103
    finally:
        worker.close()
    print("full and hair labels matched", worker.calls)

    shadow = NativePalette(label)
    try:
        assert shadow.compute(im, True, lambda: ["different"]) == ["different"]
        assert shadow.disabled and shadow.calls == 1
    finally:
        shadow.close()

    for command in ([str(BINARY) + ".absent"],
                    [sys.executable, "-c", "import time;time.sleep(10)"],
                    [sys.executable, "-c", "import sys;sys.stdout.buffer.write(bytes([0,0,0,1,48]))"]):
        worker = NativePalette(label, "native", command, timeout=0.5)
        try:
            assert worker.compute(im, False, lambda: "fallback") == "fallback"
            assert worker.disabled and worker.snapshot()["fallbacks"] == 1
        finally:
            worker.close()


def bench(palette):
    image = list(samples())[8]
    start_time = time.perf_counter()
    with subprocess.Popen([BINARY], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
        def native():
            worker.stdin.write(frame(image))
            worker.stdin.flush()
            return unpack(worker.stdout)

        def baseline():
            return [(c, r) for c, r, _ in palette(image)]

        deadline = Timer(60, worker.kill)
        deadline.start()
        try:
            first = native()
            print(dict(firstReplyMs=round((time.perf_counter() - start_time) * 1000, 3)))
            expected = baseline()
            assert first == expected
            for run in range(3):
                times = [[], []]
                for i in range(-5, 100):
                    for j in (i % 2, 1 - i % 2):
                        fn = (baseline, native)[j]
                        start = time.perf_counter()
                        out = fn()
                        elapsed = (time.perf_counter() - start) * 1000
                        assert out == expected
                        if i >= 0:
                            times[j].append(elapsed)
                print(dict(round=run + 1, samples=100,
                           conversionsPerSecond=[round(100000 / sum(t)) for t in times],
                           pythonP95Ms=round(sorted(times[0])[94], 3),
                           rustP95Ms=round(sorted(times[1])[94], 3)))
        finally:
            deadline.cancel()
            worker.kill()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["REFS_OUT"] = tmp
        from wardrobe_index import palette, color_label
        check(palette)
        check_worker(palette, color_label)
        if "--bench" in sys.argv:
            bench(palette)

"""Offline differential test. No real wardrobe files or persistent indexes."""
import io
import os
from pathlib import Path
import random
import struct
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


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["REFS_OUT"] = tmp
        from wardrobe_index import palette
        check(palette)

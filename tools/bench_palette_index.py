"""Synthetic cold and warm index runs. No real state or reference images."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

from PIL import Image


def measure(index, worker):
    with redirect_stdout(StringIO()):
        start = perf_counter()
        index.build_index(worker)
        return (perf_counter() - start) * 1000


def main(single_runs=3):
    with TemporaryDirectory() as temp:
        root = Path(temp)
        src = root / "images"
        src.mkdir()
        os.environ.update(REFS_OUT=str(root / "out"), REFS_WARDROBE_SRC=str(src))
        import wardrobe_index as index
        from native_palette import NativePalette
        out = Path(index.OUT)
        # Compare one worker per whole build on a larger cold corpus as well.
        for run in range(single_runs):
            timings = [[], []]
            for i in range(100):
                image = Image.new("RGB", (320, 480), "white")
                image.paste((i + 20, 48, 190), (25, 12, 295, 460))
                image.save(src / "f012345678.png")
                results = []
                for native in (i % 2, 1 - i % 2):
                    Path(index.CACHE_FILE).unlink(missing_ok=True)
                    worker = NativePalette(index.color_label, "native") if native else None
                    try:
                        timings[native].append(measure(index, worker))
                        if worker:
                            assert worker.calls == 2
                        results.append(json.loads((out / "wardrobe_index.json").read_text("utf8")))
                    finally:
                        if worker:
                            worker.close()
                assert results[0] == results[1]
            warm = NativePalette(index.color_label, "shadow")
            try:
                warm_ms = measure(index, warm)
                assert warm.calls == 0
            finally:
                warm.close()
            print(dict(round=run + 1, samples=100, warmMs=round(warm_ms, 2),
                       pythonP95Ms=round(sorted(timings[0])[94], 2),
                       nativeP95Ms=round(sorted(timings[1])[94], 2)))

        start = 1 if single_runs else 0
        for i in range(start, 100):
            image = Image.new("RGB", (320, 480), "white")
            image.paste((20, 48 + i, 190), (25, 12, 295, 460))
            image.save(src / ("f%08x.png" % i))
        for run in range(3):
            results = []
            for native in (False, True):
                Path(index.CACHE_FILE).unlink(missing_ok=True)
                worker = NativePalette(index.color_label, "native") if native else None
                try:
                    ms = measure(index, worker)
                    if worker:
                        assert worker.calls == 200 and worker.snapshot()["exchanges"] == 101
                    data = json.loads((out / "wardrobe_index.json").read_text("utf8"))
                    assert data["count"] == 100
                    results.append(data)
                    print(dict(round=run + 1, images=100, native=native, buildMs=round(ms, 2)))
                finally:
                    if worker:
                        worker.close()
            assert results[0] == results[1]


if __name__ == "__main__":
    main()

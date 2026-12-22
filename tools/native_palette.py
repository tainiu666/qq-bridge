"""Opt-in palette accelerator. One child and one outstanding frame per index build."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import struct
import time
import subprocess
import sys
from PIL import Image

BINARY = Path(__file__).resolve().parents[1] / "native/qq-perf/target/release" / (
    "qq-perf.exe" if os.name == "nt" else "qq-perf")


def decode(data, pixels, label):
    result = []
    denominator = None
    used = 0
    previous = pixels
    for entry in data.decode("ascii").split(",") if data else []:
        if not re.fullmatch(r"#[0-9A-F]{6}:[0-9]+:[0-9]+", entry):
            raise ValueError("invalid palette")
        color, n, total = entry.split(":")
        n, total = int(n), int(total)
        used += n
        if (len(result) >= 3 or not 0 < used <= total <= pixels or n > previous
                or n * 100 < 6 * total or denominator not in (None, total)):
            raise ValueError("invalid bucket")
        denominator, previous = total, n
        result.append((color, round(n / total, 3), label(*bytes.fromhex(color[1:]))))
    return result


class NativePalette:
    def __init__(self, label, mode="shadow", command=None, timeout=3):
        self.label, self.mode = label, mode
        self.command = command or [BINARY]
        self.timeout = timeout
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.child = None
        self.disabled = False
        self.calls = 0
        self._stats = dict(starts=0, timeouts=0, fallbacks=0, exchanges=0,
                           cold_ms=0.0, pipe_ms=0.0)

    def snapshot(self):
        return dict(self._stats, calls=self.calls, disabled=self.disabled)

    def _exchange(self, op, payload):
        # Include pipe writes in the deadline, also for a child that stops reading.
        child = self.child

        def transact():
            child.stdin.write(struct.pack(">BI", op, len(payload)) + payload)
            child.stdin.flush()
            size, = struct.unpack(">I", child.stdout.read(4))
            if size > 128:
                raise ValueError("oversized response")
            data = child.stdout.read(size)
            if len(data) != size:
                raise EOFError("truncated response")
            return data

        started = time.perf_counter()
        self._stats["exchanges"] += 1
        try:
            return self.pool.submit(transact).result(timeout=self.timeout)
        except TimeoutError:
            self._stats["timeouts"] += 1
            raise
        finally:
            self._stats["pipe_ms"] += (time.perf_counter() - started) * 1000

    def close(self):
        self.disabled = True
        if self.child is not None:
            child, self.child = self.child, None
            try:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                print("palette cleanup incomplete", file=sys.stderr)
            if child.poll() is not None:
                for stream in (child.stdin, child.stdout):
                    try:
                        stream.close()
                    except OSError:
                        pass
        self.pool.shutdown(wait=False)

    def compute_pair(self, image, baseline):
        return self._compute(image, 5, baseline)

    def compute(self, image, hair, baseline):
        return self._compute(image, 3 if hair else 2, baseline)

    def _compute(self, image, op, baseline):
        if self.disabled:
            self._stats["fallbacks"] += 1
            return baseline()
        try:
            if self.child is None:
                self._stats["starts"] += 1
                started = time.perf_counter()
                self.child = subprocess.Popen(
                    self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                if self._exchange(0, b"") != b"qq-perf/1":
                    raise ValueError("protocol mismatch")
                self._stats["cold_ms"] = (time.perf_counter() - started) * 1000
            raw = image.convert("RGB").resize((64, 96), Image.Resampling.BILINEAR).tobytes()
            packet = self._exchange(op, raw)
            if op == 5:
                full, top = packet.split(b"|")
                value = decode(full, 6144, self.label), decode(top, 2048, self.label)
                self.calls += 1
            else:
                value = decode(packet, 2048 if op == 3 else 6144, self.label)
            self.calls += 1
        except (OSError, ValueError, EOFError, TimeoutError, struct.error, RuntimeError) as exc:
            self._stats["fallbacks"] += 1
            print("palette fallback", type(exc).__name__, file=sys.stderr)
            self.close()
            return baseline()
        if self.mode == "native":
            return value
        expected = baseline()
        if value != expected:
            self._stats["fallbacks"] += 1
            print("palette mismatch, disabling worker", file=sys.stderr)
            self.close()
        return expected

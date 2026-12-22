"""Measure offline job lookup without touching the live ledger."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import draw_jobs


def measure(lookup, expected, samples):
    times = []
    for _ in range(samples):
        start = perf_counter()
        row = lookup()
        times.append((perf_counter() - start) * 1000)
        assert row == expected, row
    return round(sorted(times)[(95 * samples - 1) // 100], 3)


def main():
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / "jobs.jsonl"
        with path.open("w", encoding="utf-8") as out:
            for i in range(10000):
                print(json.dumps({"id": str(i % 5000), "status": "done" if i >= 5000 else "queued"}), file=out)
        expected = {"id": "4999", "status": "done"}

        def full():
            rows = draw_jobs.parse_jobs_lines(path.read_text(encoding="utf-8").splitlines())
            return next(r for r in rows if r["id"] == "4999")

        def indexed():
            return draw_jobs.get_job("4999", path)

        print(dict(coldMs=measure(indexed, expected, 1),
                   fullP95Ms=measure(full, expected, 100),
                   warmP95Ms=measure(indexed, expected, 100)))


if __name__ == "__main__":
    main()

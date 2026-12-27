"""Offline checks for reference-only singing review windows."""
import runpy
import unittest
from pathlib import Path

import numpy as np

windows = runpy.run_path(str(Path(__file__).with_name("sing-review.py")))["review_windows"]


class SongWindows(unittest.TestCase):
    def test_intro_bridge_outro(self):
        ref = np.full(24700, 0.002, dtype=np.float32)
        ref[3000:14000] = 0.2
        ref[16500:23500] = 0.2
        a, b = windows(ref, 100, 2500, 2)
        self.assertTrue(3000 <= a <= 11500)
        self.assertTrue(16500 <= b <= 21000)
        self.assertEqual([a, b], windows(ref * 0.25, 100, 2500, 2))

    def test_short_or_silent(self):
        self.assertEqual(windows(np.zeros(2400), 100, 2400, 4), [0])
        self.assertEqual(windows(np.zeros(3400), 100, 2500, 2), [0, 900])
        self.assertEqual(windows(np.zeros(12000), 100, 2500, 2), [0, 9500])

    def test_sparse_and_extreme_positions(self):
        for start in (0, 6000, 11500):
            ref = np.zeros(12000)
            ref[start:start+500] = 0.15
            pos, = windows(ref, 100, 2500, 2)
            self.assertTrue(0 <= pos <= start and start + 500 <= pos + 2500 <= len(ref))

    def test_no_repeated_sample_on_long_song(self):
        for n in (1, 2, 3, 4):
            starts = windows(np.ones(18000), 100, 2500, n)
            self.assertEqual(len(starts), n)
            self.assertTrue(all(b-a >= 2500 for a,b in zip(starts, starts[1:])))


if __name__ == "__main__":
    unittest.main()

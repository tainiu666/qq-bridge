import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
import draw_policy  # noqa: E402


class Clock:
    def __init__(self):
        self.t = 0.0
        self.sleeps = []

    def monotonic(self):
        return self.t

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.t += seconds


class WaitForImagesBackoffTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self._time = draw_policy.time
        draw_policy.time = self.clock

    def tearDown(self):
        draw_policy.time = self._time

    def test_long_wait_backs_off_and_respects_deadline(self):
        calls = []

        def read(path, timeout=None):
            calls.append((path, timeout))
            return {}

        with self.assertRaises(RuntimeError) as ctx:
            draw_policy.wait_for_images(read, "p1", ["s"], self.clock.t + 10)
        self.assertIn("等图超时", str(ctx.exception))
        self.assertEqual(self.clock.sleeps, [0.5, 1, 2, 2, 2, 2, 0.5])
        self.assertAlmostEqual(self.clock.t, 10.0)
        self.assertEqual(len(calls), 7)
        self.assertAlmostEqual(calls[-1][1], 0.5)
        self.assertTrue(all(path == "/history/p1" for path, _ in calls))

    def test_strict_batch_partial_waits_with_backoff(self):
        img = {"filename": "a.png"}
        replies = [
            {"p1": {"status": {"completed": False}, "outputs": {"a": {"images": [img]}}}},
            {"p1": {"status": {"completed": True}, "outputs": {"a": {"images": [img]}, "b": {"images": [img]}}}},
        ]

        def read(path, timeout=None):
            return replies.pop(0)

        images, status = draw_policy.wait_for_images(
            read, "p1", ["a", "b"], self.clock.t + 10, strict_batch=True)
        self.assertEqual(len(images), 2)
        self.assertTrue(status.get("completed"))
        self.assertEqual(self.clock.sleeps, [0.5])

    def test_strict_batch_completed_partial_raises_immediately(self):
        def read(path, timeout=None):
            return {"p1": {"status": {"completed": True}, "outputs": {"a": {"images": [{"filename": "a.png"}]}}}}

        with self.assertRaises(RuntimeError) as ctx:
            draw_policy.wait_for_images(read, "p1", ["a", "b"], self.clock.t + 10, strict_batch=True)
        self.assertIn("试稿输出不完整", str(ctx.exception))
        self.assertEqual(self.clock.sleeps, [])

    def test_transient_error_keeps_two_second_sleep_and_deadline(self):
        def read(path, timeout=None):
            raise OSError("reset")

        with self.assertRaises(RuntimeError) as ctx:
            draw_policy.wait_for_images(read, "p1", ["s"], self.clock.t + 3)
        self.assertIn("等图超时", str(ctx.exception))
        self.assertEqual(self.clock.sleeps, [2, 1])
        self.assertAlmostEqual(self.clock.t, 3.0)

if __name__ == "__main__":
    unittest.main()

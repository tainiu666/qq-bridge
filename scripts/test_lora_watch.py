"""Run from the repository root with python -m unittest scripts.test_lora_watch."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools import lora_watch as watch


class WatchLockTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        paths = patch.multiple(watch, STATE=folder.name, LOCK=str(self.root / "watch.lock"),
                               LOG=str(self.root / "watch.log"), LOCK_HANDLE=None)
        paths.start()
        self.addCleanup(paths.stop)
        self.addCleanup(self.close_lock)

    def close_lock(self):
        if watch.LOCK_HANDLE is not None:
            watch.LOCK_HANDLE.close()

    def test_idle_cycles_then_new_file(self):
        waits = []

        def tick(seconds):
            waits.append(seconds)
            if len(waits) == 3:
                (self.root / "new.pt").touch()
            if len(waits) == 6:
                raise KeyboardInterrupt

        with patch.object(sys, "argv", ["watch"]), patch.object(watch, "log"), \
                patch.object(watch, "lora_dir", return_value=str(self.root)), \
                patch.object(watch.time, "sleep", side_effect=tick), \
                patch.object(watch, "comfy_idle", return_value=True), \
                patch.object(watch, "sync_once", return_value=True) as sync:
            with self.assertRaises(KeyboardInterrupt):
                watch.main()
            self.assertEqual(waits, [20, 20, 20, 5, 20, 20])
            sync.assert_called_once_with()

    def test_second_process_cannot_take_live_lock_but_can_recover(self):
        def contender():
            result = subprocess.run([sys.executable, "-B", "-c",
                "import sys; from tools import lora_watch as w; "
                "w.STATE, w.LOCK = sys.argv[1:]; print(w.acquire_lock())",
                watch.STATE, watch.LOCK], cwd=watch.ROOT, check=True, timeout=10,
                capture_output=True, text=True)
            return result.stdout.strip()

        self.assertTrue(watch.acquire_lock())
        self.assertEqual(contender(), "False")
        self.assertTrue(watch.owns_lock())
        self.close_lock()
        self.assertEqual(contender(), "True")

    def test_pid_change_is_detected(self):
        self.assertTrue(watch.acquire_lock())
        with patch.object(os, "getpid", return_value=os.getpid() + 1):
            self.assertFalse(watch.owns_lock())

    def test_replaced_file_with_same_pid_is_not_ours(self):
        self.assertTrue(watch.acquire_lock())
        other = self.root / "replacement.lock"
        other.write_text(str(os.getpid()))
        with patch.object(watch, "LOCK", str(other)):
            self.assertFalse(watch.owns_lock())

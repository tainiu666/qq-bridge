#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""轻量离线回归：qa.ensure_worker 复用健康 worker、start.lock 排队等健康、启动失败后可重试。

全部 mock：不加载模型、不联网、不碰真实 state/服务；只用 .dispatch-tmp 下的临时状态文件。
"""
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)
try:
    import draw_metadata  # noqa: F401
except Exception:
    _stub = types.ModuleType("draw_metadata")
    _stub.png_positive_text = lambda *a, **k: ""
    sys.modules["draw_metadata"] = _stub

import qa


class EnsureWorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="qa-worker-test-")
        self.addCleanup(self.tmp.cleanup)
        self.state_path = os.path.join(self.tmp.name, "state", "qa-worker.json")
        self.lock_path = self.state_path + ".start.lock"
        os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
        env = mock.patch.dict(os.environ, {"QQB_QA_WORKER_FILE": self.state_path, "QQB_QA_WORKER": "1"})
        env.start()
        self.addCleanup(env.stop)
        qa._WORKER_STATE["disabled"] = False
        qa._WORKER_STATE["start_tried"] = False
        # 缩短等待，测试秒级完成；语义与线上一致
        for name, value in (("_WORKER_START_WAIT", 0.25), ("_WORKER_LOCK_WAIT", 0.6),
                            ("_WORKER_POLL", 0.005), ("_WORKER_START_LOCK_STALE", 15.0)):
            p = mock.patch.object(qa, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.health = {"ok": False}
        p = mock.patch.object(qa, "worker_health",
                              side_effect=lambda timeout=0.6: self.health["ok"])
        p.start()
        self.addCleanup(p.stop)
        p = mock.patch.object(qa, "comfy_python", return_value=sys.executable)
        p.start()
        self.addCleanup(p.stop)
        self.spawns = []
        self._on_spawn = None

    def _patch_popen(self):
        def fake_popen(cmd, **kwargs):
            self.spawns.append((cmd, kwargs))
            if self._on_spawn is not None:
                self._on_spawn()
            return mock.Mock()
        p = mock.patch.object(qa.subprocess, "Popen", side_effect=fake_popen)
        p.start()
        self.addCleanup(p.stop)

    def _make_live_lock(self):
        with open(self.lock_path, "w", encoding="ascii") as f:
            f.write(str(os.getpid()))

    def test_reuses_healthy_worker_without_spawning(self):
        self._patch_popen()
        self.health["ok"] = True
        self.assertTrue(qa.ensure_worker())
        self.assertEqual(self.spawns, [])
        self.assertFalse(os.path.exists(self.lock_path))
        self.assertTrue(qa._WORKER_STATE["start_tried"])

    def test_start_failure_releases_lock_and_allows_retry(self):
        self._patch_popen()
        self.assertFalse(qa.ensure_worker())
        self.assertEqual(len(self.spawns), 1)
        self.assertFalse(os.path.exists(self.lock_path), "启动失败后 start.lock 必须清理")
        self.assertFalse(qa._WORKER_STATE["start_tried"], "失败后不应锁死后续重试")
        # 第二次启动成功：必须真的再次拉起，而不是直接返回 False
        self._on_spawn = lambda: self.health.__setitem__("ok", True)
        self.assertTrue(qa.ensure_worker())
        self.assertEqual(len(self.spawns), 2)
        self.assertTrue(qa._WORKER_STATE["start_tried"])
        self.assertFalse(os.path.exists(self.lock_path))

    def test_waiter_polls_until_holder_brings_worker_healthy(self):
        self._patch_popen()
        self._make_live_lock()  # 另一个存活进程正在起 worker
        calls = {"n": 0}
        def flaky_health(timeout=0.6):
            calls["n"] += 1
            return calls["n"] > 5
        with mock.patch.object(qa, "worker_health", side_effect=flaky_health):
            self.assertTrue(qa.ensure_worker())
        self.assertEqual(self.spawns, [], "排队者只等健康，不重复拉起")
        self.assertGreater(calls["n"], 5)

    def test_stale_lock_taken_over_by_waiter(self):
        self._patch_popen()
        self._on_spawn = lambda: self.health.__setitem__("ok", True)
        self._make_live_lock()
        old = time.time() - 3600
        os.utime(self.lock_path, (old, old))
        self.assertTrue(qa.ensure_worker())
        self.assertEqual(len(self.spawns), 1, "陈旧锁应被清理后由排队者接手启动")
        self.assertFalse(os.path.exists(self.lock_path))

    def test_dead_pid_lock_taken_over_by_waiter(self):
        self._patch_popen()
        self._on_spawn = lambda: self.health.__setitem__("ok", True)
        with open(self.lock_path, "w", encoding="ascii") as f:
            f.write("2147483646")
        with mock.patch.object(qa, "_worker_pid_alive", return_value=False):
            self.assertTrue(qa.ensure_worker())
        self.assertEqual(len(self.spawns), 1)
        self.assertFalse(os.path.exists(self.lock_path))

    def test_live_lock_timeout_then_retry_succeeds(self):
        self._patch_popen()
        self._make_live_lock()
        with mock.patch.object(qa, "_WORKER_LOCK_WAIT", 0.12):
            self.assertFalse(qa.ensure_worker())
            self.assertEqual(self.spawns, [], "别人持锁且未就绪时不重复拉起")
            self.assertFalse(qa._WORKER_STATE["start_tried"])
            # 持锁者失败退出（锁被删），本次进程再次调用应可重试并启动
            os.unlink(self.lock_path)
            self._on_spawn = lambda: self.health.__setitem__("ok", True)
            self.assertTrue(qa.ensure_worker())
        self.assertEqual(len(self.spawns), 1)

    def test_disabled_worker_never_spawns(self):
        self._patch_popen()
        with mock.patch.dict(os.environ, {"QQB_QA_WORKER": "0"}):
            self.assertFalse(qa.ensure_worker())
        self.assertEqual(self.spawns, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)

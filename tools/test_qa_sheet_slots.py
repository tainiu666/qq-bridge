import os
import tempfile
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import qa_worker


with tempfile.TemporaryDirectory() as root:
    handler = object.__new__(qa_worker.Handler)
    slots = threading.BoundedSemaphore(1)
    handler.server = SimpleNamespace(sheet_slots=slots)
    handler._read_json = lambda: {"image": "fixture", "out": os.path.join(root, "sheet.jpg")}
    handler._send = Mock()

    def render(cmd, out):
        assert not slots.acquire(blocking=False)
        raise RuntimeError("fixture")

    handler._render_sheet = render
    try:
        handler._handle_sheet()
    except RuntimeError as exc:
        assert str(exc) == "fixture"
    else:
        raise AssertionError("expected render error")
    assert slots.acquire(blocking=False)
    slots.release()
    handler.server.sheet_slots = Mock()
    handler.server.sheet_slots.acquire.return_value = False
    handler._handle_sheet()
    response = handler._send.call_args.args[1]
    assert response["busy"] and not response["ok"]
    handler.server.sheet_slots.release.assert_not_called()
print("sheet slots OK")

# A synthetic interpreter exercises warm reuse, loss and bounded shutdown.
import sys

with tempfile.TemporaryDirectory() as root:
    script = os.path.join(root, "fake.py")
    with open(script, "w", encoding="utf8") as fixture:
        fixture.write("""import json, os, sys, time
for line in sys.stdin:
    if 'sleep' in line:
        time.sleep(10)
    print(json.dumps({'returncode': 0, 'pid': os.getpid()}), flush=True)
""")
    pool = qa_worker.SheetPool()
    cmd = [sys.executable, script, "work"]
    try:
        pid = pool.render(cmd)["pid"]
        assert pool.render(cmd)["pid"] == pid
        try:
            pool.render(cmd + ["sleep"], timeout=0.2)
        except TimeoutError:
            pass
        else:
            raise AssertionError("timeout not enforced")
        assert not pool.children
        assert pool.render(cmd)["returncode"] == 0
    finally:
        pool.close()
    assert not pool.children
print("warm sheet worker OK")

from PIL import Image
from unittest.mock import patch

with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, QQB_QA_LEDGER=root, QQB_QA_PICK=root):
    import audit_sheet
    source = os.path.join(root, "test.png")
    Image.new("RGB", (240, 320), (90, 150, 20)).save(source)
    expected = os.path.join(root, "cli.jpg")
    assert audit_sheet.main([source, "--out=" + expected]) == 0
    pool = qa_worker.SheetPool()
    try:
        for i in range(2):
            out = os.path.join(root, str(i) + ".jpg")
            result = pool.render([sys.executable, audit_sheet.__file__, source, "--out=" + out])
            assert result["returncode"] == 0, result
            with open(expected, "rb") as a, open(out, "rb") as b:
                assert a.read() == b.read()
        assert len(pool.children) == 1
    finally:
        pool.close()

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

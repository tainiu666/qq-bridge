#!/usr/bin/env python3
# 跑法：python -B scripts/test-draw-reconcile-terminal.py（纯临时目录+假 history，无网络）
import importlib.util, json, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("draw_jobs", ROOT / "tools" / "draw_jobs.py")
dj = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dj)

with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    out = td / "out"
    out.mkdir()
    ledger = td / "jobs.jsonl"
    rows = [
        {"id": "j-empty", "prompt_id": "p-empty", "status": "submitted", "out_dir": str(out), "save_ids": ["s"], "at": 1},
        {"id": "j-part", "prompt_id": "p-part", "status": "submitted", "out_dir": str(out), "save_ids": ["s1", "s2"], "draft": True, "seeds": [11, 22], "at": 2},
        {"id": "j-wait", "prompt_id": "p-wait", "status": "submitted", "out_dir": str(out), "save_ids": ["s"], "at": 3},
        {"id": "j-err", "prompt_id": "p-err", "status": "submitted", "out_dir": str(out), "save_ids": ["s"], "at": 4},
        {"id": "j-full", "prompt_id": "p-full", "status": "submitted", "out_dir": str(out), "save_ids": ["s"], "at": 5},
    ]
    ledger.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")
    hist = {
        "p-empty": {"status": {"status_str": "success", "completed": True}, "outputs": {}},
        "p-part": {"status": {"status_str": "success", "completed": True},
                   "outputs": {"s1": {"images": [{"filename": "a.png"}]}, "s2": {"images": []}}},
        "p-wait": {"status": {}, "outputs": {}},
        "p-err": {"status": {"status_str": "error", "completed": True}, "outputs": {}},
        "p-full": {"status": {"status_str": "success", "completed": True},
                   "outputs": {"s": {"images": [{"filename": "f.png"}]}}},
    }
    def fetch(pid):
        return {pid: hist[pid]} if pid in hist else {}
    def download(base_url, img, out_dir, timeout):
        p = Path(out_dir) / img.get("filename", "x.png")
        p.write_text("x", encoding="utf-8")
        return str(p)
    res = dj.reconcile_pending(file=ledger, comfy_url="http://127.0.0.1:1", budget_ms=5000,
                               fetch=fetch, download=download, stamp=False)
    by = {j["id"]: j for j in dj.load_jobs(ledger)}
    assert [r["job_id"] for r in res] == ["j-full"], res
    assert by["j-empty"]["status"] == "failed" and "没有图片" in by["j-empty"].get("error", "")
    assert by["j-part"]["status"] == "submitted", by["j-part"]
    assert by["j-wait"]["status"] == "submitted", by["j-wait"]
    assert by["j-err"]["status"] == "failed", by["j-err"]
    assert by["j-full"]["status"] == "reconciled", by["j-full"]
    print("reconcile terminal/seed-safety ok")

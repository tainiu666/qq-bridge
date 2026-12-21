#!/usr/bin/env node
// scripts/test-speed-residency.mjs — 离线验收 tools/draw_residency.py 的 reuse_plan。
// 全部用 mock 或本机回环 mock，不访问外网、不碰真实 state，临时文件只落在系统临时目录。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modulePath = path.join(root, 'tools', 'draw_residency.py');
const pyCandidates = [
  process.env.DSH_PYTHON, process.env.PYTHON, 'python', 'python3',
  path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
].filter(Boolean);
const py = pyCandidates.find((c) => spawnSync(c, ['-B', '--version'], { encoding: 'utf8' }).status === 0);
if (!py) throw new Error('no usable Python found; set DSH_PYTHON');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'draw-residency-'));
const probe = path.join(tmp, 'probe.py');

const probeSource = [
  'import copy, importlib.util, json, os, sys, threading, time',
  'from http.server import BaseHTTPRequestHandler, HTTPServer',
  '',
  'spec = importlib.util.spec_from_file_location("draw_residency", sys.argv[1])',
  'mod = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(mod)',
  '',
  'done = []',
  'def check(name, cond):',
  '    if not cond:',
  '        raise AssertionError(name)',
  '    done.append(name)',
  '',
  'GRAPH = {',
  '    "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "wai.safetensors"}},',
  '    "2": {"class_type": "LoraLoader", "inputs": {"lora_name": "style.safetensors", "strength_model": 0.8}},',
  '    "3": {"class_type": "KSampler", "inputs": {"steps": 20}},',
  '}',
  'KEYS = {"fingerprint", "free_mb", "allow_overlap", "reason"}',
  'def shape(p):',
  '    return (set(p) == KEYS and isinstance(p["fingerprint"], str) and len(p["fingerprint"]) == 16',
  '            and isinstance(p["allow_overlap"], bool) and isinstance(p["reason"], str)',
  '            and (p["free_mb"] is None or (isinstance(p["free_mb"], (int, float)) and p["free_mb"] >= 0)))',
  '',
  'gpu8 = {"devices": [{"name": "cuda:0", "type": "cuda", "vram_total": 8 * 1024**3, "vram_free": 300 * 1024**2}]}',
  'p = mod.reuse_plan(gpu8, GRAPH)',
  'check("keys-and-types", shape(p))',
  'check("gpu8-low-free-allows-cpu-overlap", p["allow_overlap"] is True and p["free_mb"] == 300.0)',
  'check("gpu8-reason", p["reason"] == "ok-gpu-overlap")',
  '',
  'p4 = mod.reuse_plan({"devices": [{"type": "cuda", "vram_total": 4 * 1024**3, "vram_free": 2 * 1024**3}]}, GRAPH)',
  'check("gpu4-serial", p4["allow_overlap"] is False and p4["free_mb"] == 2048.0 and p4["reason"] == "low-vram-serial")',
  'pcpu = mod.reuse_plan({"devices": [{"type": "cpu", "vram_total": 16 * 1024**3, "vram_free": 15 * 1024**3}]}, GRAPH)',
  'check("cpu-serial", pcpu["allow_overlap"] is False and pcpu["free_mb"] is None and pcpu["reason"] == "cpu-device-serial")',
  'pnone = mod.reuse_plan({"devices": []}, GRAPH)',
  'check("no-device-serial", pnone["allow_overlap"] is False and pnone["free_mb"] is None and shape(pnone))',
  'pbad = mod.reuse_plan({}, GRAPH)',
  'check("bad-stats-serial", pbad["allow_overlap"] is False and pbad["free_mb"] is None)',
  'perr = mod.reuse_plan(lambda timeout: (_ for _ in ()).throw(OSError("offline")), GRAPH)',
  'check("mock-error-serial", perr["allow_overlap"] is False and perr["free_mb"] is None and perr["reason"] == "stats-unavailable-serial")',
  '',
  'g_lora = copy.deepcopy(GRAPH); g_lora["2"]["inputs"]["lora_name"] = "other.safetensors"',
  'g_ckpt = copy.deepcopy(GRAPH); g_ckpt["1"]["inputs"]["ckpt_name"] = "other.safetensors"',
  'g_w = copy.deepcopy(GRAPH); g_w["2"]["inputs"]["strength_model"] = 0.5',
  'g_win = copy.deepcopy(GRAPH)',
  'g_win["1"]["inputs"]["ckpt_name"] = "WAI.SAFETENSORS"',
  'g_win["2"]["inputs"]["lora_name"] = "sub\\\\style.safetensors"',
  'f = p["fingerprint"]',
  'check("fingerprint-stable", mod.reuse_plan(gpu8, GRAPH)["fingerprint"] == f)',
  'check("fingerprint-lora-changes", mod.reuse_plan(gpu8, g_lora)["fingerprint"] != f)',
  'check("fingerprint-ckpt-changes", mod.reuse_plan(gpu8, g_ckpt)["fingerprint"] != f)',
  'check("fingerprint-weight-changes", mod.reuse_plan(gpu8, g_w)["fingerprint"] != f)',
  'check("fingerprint-empty-graph", mod.reuse_plan(gpu8, {})["fingerprint"] != f)',
  'g_lora_win = copy.deepcopy(GRAPH)',
  'g_lora_win["1"]["inputs"]["ckpt_name"] = "WAI.SAFETENSORS"',
  'g_lora_win["2"]["inputs"]["lora_name"] = "STYLE.SAFETENSORS"',
  'check("fingerprint-case-normalized", mod.reuse_plan(gpu8, g_lora_win)["fingerprint"] == f)',
  '',
  'class ObjMock:',
  '    def __init__(self): self.calls = []',
  '    def get_json(self, p, timeout=None):',
  '        self.calls.append((p, timeout)); return gpu8',
  'obj = ObjMock(); po = mod.reuse_plan(obj, GRAPH, timeout=0.5)',
  'check("object-mock", po["allow_overlap"] is True and po["free_mb"] == 300.0 and obj.calls == [("/system_stats", 0.5)])',
  '',
  'seen = []',
  'class H(BaseHTTPRequestHandler):',
  '    def do_GET(self):',
  '        seen.append(("GET", self.path))',
  '        body = json.dumps({"devices": [{"type": "cuda", "vram_total": 8 * 1024**3, "vram_free": 512 * 1024**2}]}).encode()',
  '        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)',
  '    def do_POST(self):',
  '        seen.append(("POST", self.path)); self.send_response(405); self.end_headers()',
  '    def log_message(self, *a): pass',
  'srv = HTTPServer(("127.0.0.1", 0), H)',
  'threading.Thread(target=srv.serve_forever, daemon=True).start()',
  'try:',
  '    ph = mod.reuse_plan("127.0.0.1:%d" % srv.server_port, GRAPH)',
  'finally:',
  '    srv.shutdown(); srv.server_close()',
  'check("localhost-http-readonly", ph["allow_overlap"] is True and ph["free_mb"] == 512.0 and seen == [("GET", "/system_stats")])',
  'check("localhost-http-fingerprint", ph["fingerprint"] == f)',
  '',
  'class HS(H):',
  '    def do_GET(self):',
  '        time.sleep(0.6); H.do_GET(self)',
  'srv2 = HTTPServer(("127.0.0.1", 0), HS)',
  'threading.Thread(target=srv2.serve_forever, daemon=True).start()',
  't0 = time.monotonic()',
  'ps = mod.reuse_plan("http://127.0.0.1:%d" % srv2.server_port, GRAPH, timeout=0.1)',
  'dt = time.monotonic() - t0',
  'srv2.shutdown(); srv2.server_close()',
  'check("timeout-conservative", ps["allow_overlap"] is False and ps["free_mb"] is None and dt < 1.5)',
  '',
  'check("no-side-effects", sorted(os.listdir(os.getcwd())) == ["probe.py"])',
  'print(json.dumps({"ok": True, "checks": done}, ensure_ascii=False))',
].join('\n') + '\n';

fs.writeFileSync(probe, probeSource, 'utf8');
const existed = fs.existsSync(path.join(root, 'state'));
let out;
try {
  const run = spawnSync(py, ['-B', probe, modulePath], {
    cwd: tmp, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (run.status !== 0) {
    console.error(run.stdout || '');
    console.error(run.stderr || '');
    throw new Error('residency probe failed: status=' + run.status);
  }
  out = JSON.parse(run.stdout.trim().split('\n').pop());
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (!out.ok || out.checks.length !== 19) {
  throw new Error('unexpected probe summary: ' + JSON.stringify(out));
}
if (!fs.existsSync(modulePath)) {
  throw new Error('missing module: ' + modulePath);
}
if (!existed && fs.existsSync(path.join(root, 'state'))) {
  throw new Error('test must not create repo state/');
}
process.stdout.write('[residency] ' + out.checks.length + ' checks passed: ' + out.checks.join(', ') + '\n');

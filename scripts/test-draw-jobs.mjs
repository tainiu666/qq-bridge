#!/usr/bin/env node
// 画图引擎二阶段回归：任务台账、超时对账、GPU 租约等待/续租/释放、试稿选优。
// 跑法：node scripts/test-draw-jobs.mjs
// 全部使用临时目录 / 合成数据 / 本地临时 HTTP 服务，不读写真实 state，不碰真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = path.join(ROOT, 'tools');
const scriptSeq = { n: 0 };

function quoteArg(value) {
  const s = String(value);
  return /[\s"'&|<>^()]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
}

function detectPython() {
  const candidates = [];
  for (const name of ['QQB_DRAW_JOBS_PYTHON', 'QQB_PYTHON', 'PYTHON', 'COMFY_PYTHON']) {
    if (process.env[name]) candidates.push([process.env[name]]);
  }
  candidates.push(['python'], ['python3'], ['py', '-3']);
  for (const parts of candidates) {
    const r = spawnSync([...parts, '--version'].map(quoteArg).join(' '), {
      shell: true, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    if (r.status === 0 && /Python\s+\d/i.test(String(r.stdout || '') + String(r.stderr || ''))) return { parts };
  }
  return null;
}

const PY = detectPython();
const PY_SKIP = PY ? false : 'Python 不可用';

function tmpDir(t, prefix = 'qqb-draw-jobs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows 偶发占用 */ } });
  return dir;
}

function baseEnv(dir, extra = {}) {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    QQB_DRAW_JOBS_FILE: path.join(dir, 'state', 'draw-jobs.jsonl'),
    QQB_GPU_LEASE_FILE: path.join(dir, 'state', 'gpu-lease.json'),
    QQB_DRAW_JOBS_LEDGER: path.join(dir, 'state', 'draw-jobs.jsonl'),
    COMFY_URL: extra.COMFY_URL || 'http://127.0.0.1:1',
    ...extra,
  };
}

function runPy(code, { dir, env, cwd = TOOLS, timeout = 90000 } = {}) {
  if (!PY) throw new Error('Python 不可用');
  const file = path.join(dir, 'py-' + (++scriptSeq.n) + '.py');
  fs.writeFileSync(file, code, 'utf8');
  return spawnSync([...PY.parts, file].map(quoteArg).join(' '), {
    shell: true, encoding: 'utf8', timeout, cwd, env,
  });
}

function runPyJson(code, opts) {
  const r = runPy(code, opts);
  assert.equal(r.status, 0, 'python 退出码 ' + r.status + '\nstdout: ' + (r.stdout || '') + '\nstderr: ' + (r.stderr || ''));
  const text = String(r.stdout || '').trim();
  const start = text.search(/[[{]/);
  assert.ok(start >= 0, '没有输出 JSON：' + text.slice(0, 400));
  return JSON.parse(text.slice(start));
}

function runTool(args, { env, cwd = ROOT, timeout = 90000 } = {}) {
  if (!PY) throw new Error('Python 不可用');
  return spawnSync([...PY.parts, ...args].map(quoteArg).join(' '), {
    shell: true, encoding: 'utf8', timeout, cwd, env,
  });
}

// 服务端测试必须异步起子进程，否则 spawnSync 阻塞 Node 事件循环，本地 HTTP 服务回不了包。
function runToolAsync(args, { env, cwd = ROOT, timeout = 90000 } = {}) {
  if (!PY) return Promise.reject(new Error('Python 不可用'));
  return new Promise((resolve, reject) => {
    const child = spawn([...PY.parts, ...args].map(quoteArg).join(' '), {
      shell: true, cwd, env, windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

// 1x1 PNG；reconcile 对账测试不再依赖 PIL 才能验证原文件保留。
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');

const REAL_STATE_FILES = ['state/draw-jobs.jsonl', 'state/gpu-lease.json'];
function realStateSnapshot() {
  return REAL_STATE_FILES.map((rel) => {
    try {
      const st = fs.statSync(path.join(ROOT, rel));
      return rel + ':' + st.size + ':' + Math.floor(st.mtimeMs);
    } catch { return rel + ':absent'; }
  });
}
const STATE_BEFORE = realStateSnapshot();

test('draw_jobs：append/update/load/reparse 折叠事件，坏行容错，环境变量覆盖台账路径', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const outDir = path.join(dir, 'out');
  const env = baseEnv(dir);
  const result = runPyJson(`
import json, os, sys
sys.path.insert(0, os.environ["TOOLS_DIR"])
import draw_jobs as dj
f = os.environ["QQB_DRAW_JOBS_FILE"]
j = dj.append_job({"prompt_id": "p1", "engine": "hq2", "base": "illustrious",
                   "out_dir": os.environ["TEST_OUT"], "save_ids": ["9"], "status": "submitted", "seed": 123})
dj.update_job(j["id"], status="done", files=["a.png", "b.png"], finished_at=111)
dj.update_job(j["id"], status="done", files=["c.png"], finished_at=None)
open(f, "a", encoding="utf-8").write("not-json" + chr(10))
jobs = dj.load_jobs()
print(json.dumps({"job": jobs[0], "id": j["id"], "count": len(jobs),
                  "rep": len(dj.reparse()), "path": str(dj.resolve_jobs_file()),
                  "missing": dj.update_job("no-such", status="done")}))
`, { dir, env: { ...env, TOOLS_DIR: TOOLS, TEST_OUT: outDir } });
  assert.equal(result.count, 1);
  assert.equal(result.job.id, result.id);
  assert.equal(result.job.status, 'done');
  assert.deepEqual(result.job.files, ['c.png']);
  assert.equal(result.job.prompt_id, 'p1');
  assert.equal(result.job.engine, 'hq2');
  assert.equal(result.job.seed, 123);
  assert.equal(result.job.finished_at, 111);
  assert.equal(result.rep, 1);
  assert.equal(result.path, env.QQB_DRAW_JOBS_FILE);
  assert.equal(result.missing, null);
  assert.ok(result.id.startsWith('dj-'));

  const cli = runTool(['tools/draw_jobs.py', '--file', env.QQB_DRAW_JOBS_FILE, 'status', '--json'], { env, cwd: ROOT });
  assert.equal(cli.status, 0, cli.stderr);
  const status = JSON.parse(cli.stdout);
  assert.equal(status.file, env.QQB_DRAW_JOBS_FILE);
  assert.equal(status.jobs.length, 1);
  assert.equal(status.jobs[0].status, 'done');
});

test('draw_jobs：reconcile 下载已完成任务、保留 ComfyUI 元数据，跳过运行中/查不到/查询失败', { skip: PY_SKIP }, async (t) => {
  const dir = tmpDir(t);
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  // 已有同名文件，验证对账不会覆盖旧图
  fs.writeFileSync(path.join(outDir, 'late.png'), 'KEEP-OLD', 'utf8');
  // 用 Pillow 造带 prompt/workflow 文本块的 PNG，验证对账不覆盖原始字段
  const fixture = path.join(dir, 'fixture.png');
  runPy(`
from PIL import Image, PngImagePlugin
info = PngImagePlugin.PngInfo()
info.add_text("prompt", '{"1": {"class_type": "SaveImage"}}')
info.add_text("workflow", '{"nodes": []}')
Image.new("RGB", (8, 8), (20, 40, 80)).save(r"${fixture}", pnginfo=info)
`, { dir, env: baseEnv(dir) });
  const pngBytes = fs.readFileSync(fixture);

  const hits = [];
  const { url } = await startServer(t, (req, res) => {
    hits.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(pngBytes);
    }
    if (u.pathname === '/history/p-done') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ 'p-done': {
        status: { status_str: 'success', completed: true },
        outputs: { s1: { images: [{ filename: 'done.png', subfolder: '', type: 'output' }] } },
      } }));
    }
    if (u.pathname === '/history/p-late') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ 'p-late': {
        status: { status_str: 'success', completed: true },
        outputs: { s2: { images: [{ filename: 'late.png', subfolder: '', type: 'output' }] } },
      } }));
    }
    if (u.pathname === '/history/p-run') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ 'p-run': { status: { completed: false }, outputs: {} } }));
    }
    if (u.pathname === '/history/p-miss') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    if (u.pathname === '/history/p-fail') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('boom');
    }
    if (u.pathname === '/history/p-err') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ 'p-err': {
        status: { status_str: 'error', completed: true, messages: ['boom'] }, outputs: {},
      } }));
    }
    res.writeHead(404);
    res.end('not found');
  });

  const ledger = path.join(dir, 'state', 'draw-jobs.jsonl');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const lines = [
    { id: 'job-done', prompt_id: 'p-done', engine: 'hq2', base: 'illustrious', out_dir: outDir, save_ids: ['s1'], status: 'submitted', seed: 7, at: 1 },
    { id: 'job-late', prompt_id: 'p-late', engine: 'flow', base: 'qwen21', out_dir: outDir, save_ids: ['s2'], status: 'timeout', at: 2 },
    { id: 'job-run', prompt_id: 'p-run', engine: 'flow', base: 'illustrious', out_dir: outDir, save_ids: ['s1'], status: 'submitted', at: 3 },
    { id: 'job-miss', prompt_id: 'p-miss', engine: 'flow', base: 'illustrious', out_dir: outDir, save_ids: ['s1'], status: 'submitted', at: 4 },
    { id: 'job-fail', prompt_id: 'p-fail', engine: 'flow', base: 'illustrious', out_dir: outDir, save_ids: ['s1'], status: 'submitted', at: 5 },
    { id: 'job-err', prompt_id: 'p-err', engine: 'flow', base: 'illustrious', out_dir: outDir, save_ids: ['s1'], status: 'submitted', at: 6 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(ledger, lines, 'utf8');

  const env = baseEnv(dir, { QQB_DRAW_JOBS_FILE: ledger });
  const cli = await runToolAsync(['tools/draw_jobs.py', '--file', ledger, 'reconcile', '--comfy-url', url, '--budget-ms', '5000', '--json'], { env, cwd: ROOT });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.file, ledger);
  const byId = Object.fromEntries(out.reconciled.map((r) => [r.job_id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['job-done', 'job-late']);
  assert.equal(byId['job-done'].status, 'reconciled');
  assert.equal(byId['job-done'].prompt_id, 'p-done');
  assert.ok(byId['job-done'].path.endsWith('done.png'));
  assert.ok(fs.existsSync(byId['job-done'].path));
  assert.ok(byId['job-late'].path.endsWith('late_1.png'), '不能覆盖已有文件：' + byId['job-late'].path);
  assert.equal(fs.readFileSync(path.join(outDir, 'late.png'), 'utf8'), 'KEEP-OLD');
  assert.match(cli.stderr, /\[对账\]/);

  const statusCli = await runToolAsync(['tools/draw_jobs.py', '--file', ledger, 'status', '--json'], { env, cwd: ROOT });
  assert.equal(statusCli.status, 0, statusCli.stderr);
  const jobs = Object.fromEntries(JSON.parse(statusCli.stdout).jobs.map((j) => [j.id, j]));
  assert.equal(jobs['job-done'].status, 'reconciled');
  assert.deepEqual(jobs['job-done'].files, [byId['job-done'].path]);
  assert.equal(jobs['job-done'].prompt_id, 'p-done');
  assert.equal(jobs['job-late'].status, 'reconciled');
  assert.equal(jobs['job-run'].status, 'submitted');
  assert.equal(jobs['job-miss'].status, 'submitted');
  assert.equal(jobs['job-fail'].status, 'submitted');
  assert.equal(jobs['job-err'].status, 'failed');
  assert.match(String(jobs['job-err'].error || ''), /ComfyUI 执行失败/);
  assert.ok(hits.some((u) => u.startsWith('/history/p-done')));
  assert.ok(hits.some((u) => u.startsWith('/view?')));

  // 对账写回最小元数据，同时保留 ComfyUI 原有 prompt/workflow 文本块
  const metaOut = runPyJson(`
import json
from PIL import Image
with Image.open(${JSON.stringify(byId['job-done'].path)}) as im:
    text = dict(getattr(im, "text", None) or {})
print(json.dumps({k: text.get(k) for k in ("prompt", "workflow", "dsh_reconciled", "dsh_engine", "dsh_job_id", "dsh_seed")}))
`, { dir, env: baseEnv(dir) });
  assert.equal(metaOut.prompt, '{"1": {"class_type": "SaveImage"}}');
  assert.equal(metaOut.workflow, '{"nodes": []}');
  assert.equal(metaOut.dsh_reconciled, '1');
  assert.equal(metaOut.dsh_engine, 'hq2');
  assert.equal(metaOut.dsh_job_id, 'job-done');
  assert.equal(metaOut.dsh_seed, '7');
});

test('submit：/prompt 拿到 prompt_id 后记 submitted，成功记 done 并写回 timing 字段，租约释放', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const outDir = path.join(dir, 'out');
  const env = baseEnv(dir, { TEST_OUT: outDir, TOOLS_DIR: TOOLS });
  const out = runPyJson(`
import json, os, sys, time
sys.path.insert(0, os.environ["TOOLS_DIR"])
import comfy_flow as cf
import draw_jobs as dj
import gpu_lease as gl
cf.COMFY = "http://127.0.0.1:1"
seen = {}
def fake_json(path, payload=None, timeout=30):
    assert path == "/prompt", path
    return {"prompt_id": "pid-ok"}
cf._json = fake_json
def fake_wait(read_history, pid, save_ids, deadline):
    seen["lease"] = gl.read_lease(os.environ["QQB_GPU_LEASE_FILE"])
    return [{"filename": "x.png", "subfolder": "", "type": "output"}], {"messages": []}
cf.wait_for_images = fake_wait
def fake_download(img, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    p = os.path.join(out_dir, "x.png")
    open(p, "wb").write(b"x")
    return p
cf._download = fake_download
timing = {}
files = cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=5,
                  out_dir=os.environ["TEST_OUT"], timing=timing, engine="flow",
                  base="illustrious", seed=42)
print(json.dumps({"files": files, "timing": timing, "seen": seen,
                  "jobs": dj.load_jobs(), "lease_after": os.path.exists(os.environ["QQB_GPU_LEASE_FILE"]),
                  "lock_after": os.path.exists(os.environ["QQB_GPU_LEASE_FILE"] + ".lock")}))
`, { dir, env });
  assert.equal(out.jobs.length, 1);
  const job = out.jobs[0];
  assert.equal(job.status, 'done');
  assert.equal(job.prompt_id, 'pid-ok');
  assert.equal(job.engine, 'flow');
  assert.equal(job.base, 'illustrious');
  assert.equal(job.seed, 42);
  assert.deepEqual(job.save_ids, ['1']);
  assert.equal(job.out_dir, outDir);
  assert.deepEqual(job.files, [path.join(outDir, 'x.png')]);
  assert.ok(job.finished_at > 0);
  assert.equal(out.timing.job_id, job.id);
  assert.equal(out.timing.prompt_id, 'pid-ok');
  assert.equal(typeof out.timing.lease_wait_ms, 'number');
  assert.deepEqual(out.timing.reconciled, []);
  assert.equal(out.seen.lease.holder, 'draw');
  assert.match(out.seen.lease.note, /^flow-/);
  assert.ok(out.seen.lease.ttlMs >= 660000, 'TTL 至少覆盖 timeout 且默认 >= 660000ms');
  assert.equal(out.lease_after, false, '结束后必须删除自己持有的租约');
  assert.equal(out.lock_after, false, '不应残留锁文件');
});

test('submit：等待超时记 timeout、执行失败记 failed，超时记录保留供对账', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir, { TOOLS_DIR: TOOLS });
  const out = runPyJson(`
import json, os, sys
sys.path.insert(0, os.environ["TOOLS_DIR"])
import comfy_flow as cf
import draw_jobs as dj
from gpu_lease import read_lease
cf.COMFY = "http://127.0.0.1:1"
def fake_json(path, payload=None, timeout=30):
    return {"prompt_id": "pid-" + mode}
cf._json = fake_json
def fake_download(img, out_dir):
    return os.path.join(out_dir, "never.png")
cf._download = fake_download
res = {}
for mode in ("timeout", "failed"):
    def fake_wait(read_history, pid, save_ids, deadline):
        if mode == "timeout":
            raise RuntimeError("等图超时 prompt_id=" + pid + "，先核对队列和历史，勿重复提交。")
        raise RuntimeError("ComfyUI 执行失败：boom")
    cf.wait_for_images = fake_wait
    try:
        cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=2,
                  out_dir=os.environ["QQB_GPU_LEASE_FILE"] + ".out", engine="flow", base="illustrious")
        res[mode] = {"raised": False}
    except Exception as e:
        res[mode] = {"raised": True, "error": str(e), "type": type(e).__name__}
    res[mode]["lease_after"] = os.path.exists(os.environ["QQB_GPU_LEASE_FILE"])
    res[mode]["jobs"] = [j for j in dj.load_jobs() if j.get("prompt_id") == "pid-" + mode]
print(json.dumps(res))
`, { dir, env });
  assert.equal(out.timeout.raised, true);
  assert.equal(out.timeout.type, 'RuntimeError');
  assert.equal(out.timeout.lease_after, false);
  assert.equal(out.timeout.jobs.length, 1);
  assert.equal(out.timeout.jobs[0].status, 'timeout');
  assert.match(out.timeout.jobs[0].error, /等图超时/);
  assert.equal(out.failed.raised, true);
  assert.equal(out.failed.type, 'RuntimeError');
  assert.equal(out.failed.lease_after, false);
  assert.equal(out.failed.jobs.length, 1);
  assert.equal(out.failed.jobs[0].status, 'failed');
  assert.match(out.failed.jobs[0].error, /执行失败/);
});

test('租约：被 sing/TTS 占用时等待上限生效并抛清晰中文错误，释放后能等到并成功，TTL 按环境变量且后台续租', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir, { TOOLS_DIR: TOOLS, TEST_OUT: dir, QQB_DRAW_LEASE_WAIT_MS: '250' });
  const out = runPyJson(`
import json, os, sys, threading, time
sys.path.insert(0, os.environ["TOOLS_DIR"])
import comfy_flow as cf
import draw_jobs as dj
import gpu_lease as gl
cf.COMFY = "http://127.0.0.1:1"
lease_file = os.environ["QQB_GPU_LEASE_FILE"]
calls = {"prompt": 0}
def fake_json(path, payload=None, timeout=30):
    calls["prompt"] += 1
    return {"prompt_id": "pid-wait"}
cf._json = fake_json
cf.wait_for_images = lambda *a, **k: ([{"filename": "w.png", "subfolder": "", "type": "output"}], {})
cf._download = lambda img, out_dir: os.path.join(out_dir, "w.png")

# A. 活跃 sing 占着，等待上限 QQB_DRAW_LEASE_WAIT_MS=250ms
gl.write_lease("sing", "singSong", file=lease_file)
t0 = time.monotonic()
try:
    cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=2,
              out_dir=os.path.join(os.environ["TEST_OUT"], "a"), engine="flow", base="illustrious")
    sing_error = None
except RuntimeError as e:
    sing_error = str(e)
sing_elapsed = time.monotonic() - t0
sing_lease = gl.read_lease(lease_file)
sing_jobs = dj.load_jobs()
sing_prompt_calls = calls["prompt"]

# B. 启动中的 TTS 也挡画图
gl.release_lease("sing", "done", file=lease_file)
gl.write_lease("tts", "starting", file=lease_file)
try:
    cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=2,
              out_dir=os.path.join(os.environ["TEST_OUT"], "b"), engine="flow", base="illustrious")
    tts_error = None
except RuntimeError as e:
    tts_error = str(e)
gl.write_lease("tts", "woke", file=lease_file)
gl.release_lease("tts", "done", file=lease_file)

# C. 等待期间 sing 放掉 → 画图拿到租约并完成
os.environ["QQB_DRAW_LEASE_WAIT_MS"] = "2000"
gl.write_lease("sing", "singSong", file=lease_file)
def release_later():
    time.sleep(0.15)
    gl.release_lease("sing", "done", file=lease_file)
thread = threading.Thread(target=release_later)
thread.start()
timing = {}
files = cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=5,
                  out_dir=os.path.join(os.environ["TEST_OUT"], "c"), timing=timing,
                  engine="flow", base="illustrious")
thread.join()
lease_after_c = os.path.exists(lease_file)
jobs_c = dj.load_jobs()

# D. TTL 环境变量覆盖 900ms，后台线程按 TTL/3 续租
os.environ["QQB_DRAW_LEASE_TTL_MS"] = "900"
seen = {}
def wait_with_renew(read_history, pid, save_ids, deadline):
    before = gl.read_lease(lease_file)
    time.sleep(0.48)
    after = gl.read_lease(lease_file)
    seen["before"] = before
    seen["after"] = after
    return [{"filename": "r.png", "subfolder": "", "type": "output"}], {}
cf.wait_for_images = wait_with_renew
cf.submit({"1": {"class_type": "SaveImage", "inputs": {}}}, "1", timeout=5,
          out_dir=os.path.join(os.environ["TEST_OUT"], "d"), engine="flow", base="illustrious")
print(json.dumps({
    "sing_error": sing_error, "sing_elapsed": sing_elapsed,
    "sing_holder": (sing_lease or {}).get("holder"), "sing_jobs": len(sing_jobs),
    "sing_prompt_calls": sing_prompt_calls,
    "tts_error": tts_error,
    "wait_ok": len(files), "lease_wait_ms": timing.get("lease_wait_ms"),
    "lease_after_c": lease_after_c, "jobs_c": [(j["status"], j["prompt_id"]) for j in jobs_c],
    "renew_before": seen.get("before"), "renew_after": seen.get("after"),
    "lease_after_d": os.path.exists(lease_file),
}))
`, { dir, env });
  assert.ok(out.sing_error, '被占用必须抛错');
  assert.match(out.sing_error, /GPU 画图租约被唱歌 sing/);
  assert.match(out.sing_error, /占用/);
  assert.ok(out.sing_error.includes(env.QQB_GPU_LEASE_FILE), '错误里要给出 lease 文件路径');
  assert.ok(out.sing_elapsed >= 0.2 && out.sing_elapsed < 1.8, '应等待约 250ms 上限：' + out.sing_elapsed);
  assert.equal(out.sing_holder, 'sing', '失败不能改动别人的租约');
  assert.equal(out.sing_jobs, 0, '没拿到租约不能写任务台账');
  assert.equal(out.sing_prompt_calls, 0, '没拿到租约不能 POST /prompt');
  assert.ok(out.tts_error);
  assert.match(out.tts_error, /语音合成 TTS/);
  assert.equal(out.wait_ok, 1);
  assert.ok(out.lease_wait_ms >= 100, '应记录租约等待时间：' + out.lease_wait_ms);
  assert.equal(out.lease_after_c, false);
  assert.deepEqual(out.jobs_c, [['done', 'pid-wait']]);
  assert.equal(out.renew_before.holder, 'draw');
  assert.equal(out.renew_before.ttlMs, 900);
  assert.equal(out.renew_after.holder, 'draw');
  assert.equal(out.renew_after.ttlMs, 900);
  assert.ok(out.renew_after.at > out.renew_before.at, '后台线程应已续租：' + JSON.stringify([out.renew_before, out.renew_after]));
  assert.equal(out.lease_after_d, false, '续租测试结束也要释放自己的租约');
});

test('hq2 run：记录 submitted→done/timeout，结果带 job_id/prompt_id/lease_wait_ms/reconciled，租约释放', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const outDir = path.join(dir, 'out');
  const env = baseEnv(dir, { TOOLS_DIR: TOOLS, TEST_OUT: outDir, TEST_PNG_B64: PNG_B64 });
  const out = runPyJson(`
import base64, json, os, sys, time, types
sys.path.insert(0, os.environ["TOOLS_DIR"])
import draw_hq2 as hq2
import draw_jobs as dj
import gpu_lease as gl
PNG = base64.b64decode(os.environ["TEST_PNG_B64"])
class Resp:
    def __init__(self, data): self.data = data
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return self.data

hq2.SERVER = "http://127.0.0.1:1"
hq2.build_graph = lambda a: ({"1": {"class_type": "SaveImage", "inputs": {}}}, "1")
hq2.http_json = lambda path, payload=None, timeout=30: {"prompt_id": "hq-pid"}
hq2.urllib.request.urlopen = lambda url, timeout=120: Resp(PNG)

def mkargs():
    return types.SimpleNamespace(
        deadline=time.monotonic() + 20, check_style="standard", out_dir=os.environ["TEST_OUT"],
        seed=321, steps=20, width=64, height=64, no_hires=True, hires_scale=1.68,
        hires_denoise=0.55, hires_steps=26, no_upscale=True, upscale=False,
        upscale_model="4x.pth", sampler="euler_ancestral", scheduler="normal", cfg=5.0,
        no_face=True, face=False, face_guide=640, face_denoise=0.4, face_cycle=1,
        hand=False, hand_guide=512, hand_denoise=0.5, check=False,
    )

hq2.wait_for_images = lambda http_json, pid, save_ids, deadline: (
    [{"filename": "hq.png", "subfolder": "", "type": "output"}], {"messages": []})
res = hq2.run(mkargs())
lease_after_done = os.path.exists(os.environ["QQB_GPU_LEASE_FILE"])
jobs_done = dj.load_jobs()

# timeout 分支
open(os.environ["QQB_DRAW_JOBS_FILE"], "w").close()
hq2.http_json = lambda path, payload=None, timeout=30: {"prompt_id": "hq-timeout"}
def wait_timeout(http_json, pid, save_ids, deadline):
    raise RuntimeError("等图超时 prompt_id=" + pid + "，先核对队列和历史，勿重复提交。")
hq2.wait_for_images = wait_timeout
try:
    hq2.run(mkargs())
    timeout_raised = False
except RuntimeError as e:
    timeout_raised = True
    timeout_msg = str(e)
lease_after_timeout = os.path.exists(os.environ["QQB_GPU_LEASE_FILE"])
jobs_timeout = dj.load_jobs()
print(json.dumps({
    "res": {k: res.get(k) for k in ("job_id", "prompt_id", "lease_wait_ms", "reconciled", "engine", "path", "files")},
    "lease_after_done": lease_after_done, "jobs_done": jobs_done,
    "timeout_raised": timeout_raised, "timeout_msg": timeout_msg,
    "lease_after_timeout": lease_after_timeout, "jobs_timeout": jobs_timeout,
}))
`, { dir, env });
  assert.equal(out.res.prompt_id, 'hq-pid');
  assert.ok(out.res.job_id && out.res.job_id.startsWith('dj-'));
  assert.equal(typeof out.res.lease_wait_ms, 'number');
  assert.deepEqual(out.res.reconciled, []);
  assert.equal(out.res.engine, 'hq2');
  assert.ok(out.res.files.length === 1);
  assert.equal(out.lease_after_done, false);
  assert.equal(out.jobs_done.length, 1);
  assert.equal(out.jobs_done[0].status, 'done');
  assert.equal(out.jobs_done[0].engine, 'hq2');
  assert.equal(out.jobs_done[0].base, 'illustrious');
  assert.equal(out.jobs_done[0].prompt_id, 'hq-pid');
  assert.deepEqual(out.jobs_done[0].files, out.res.files);
  assert.equal(out.timeout_raised, true);
  assert.match(out.timeout_msg, /等图超时/);
  assert.equal(out.lease_after_timeout, false);
  assert.equal(out.jobs_timeout.length, 1);
  assert.equal(out.jobs_timeout[0].status, 'timeout');
  assert.equal(out.jobs_timeout[0].prompt_id, 'hq-timeout');
});

test('试稿选优纯函数：最高分、缺失/异常回退、顺序回退、并列取先、seed 生成', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir, { TOOLS_DIR: TOOLS });
  const out = runPyJson(`
import json, math, os, random, sys
sys.path.insert(0, os.environ["TOOLS_DIR"])
import draw_hq2 as hq2
pick = hq2.pick_best_draft
out = {
  "normal": pick([{"seed": 1, "score": 80}, {"seed": 2, "score": 92}, {"seed": 3, "score": 88}]),
  "tie": pick([{"seed": 1, "score": 90}, {"seed": 2, "score": 90}]),
  "bad": pick([{"seed": 11, "score": None}, {"seed": 12, "score": "bad"},
               {"seed": 13, "score": float("nan")}, {"seed": 14, "score": float("inf")},
               {"seed": 15, "score": 70.0}]),
  "all_bad": pick([{"seed": 21, "score": None}, {"seed": 22, "score": "x"}]),
  "empty": pick([]),
  "pairs": pick([{"seed": 31, "score": 50}, {"seed": 32, "score": 60}]),
  "fixed_seeds": hq2.draft_seeds_for(123, 3),
  "wrapped_seeds": hq2.draft_seeds_for(2 ** 31 - 1, 3),
  "random_seeds": hq2.draft_seeds_for(-1, 4, random.Random(7)),
  "time_ok": [hq2.draft_time_ok(100, 10), hq2.draft_time_ok(6, 4), hq2.draft_time_ok(0, 0)],
  "scores": [hq2._valid_draft_score(v) for v in (None, True, "bad", float("nan"), -1, 0, 88.5)],
}
print(json.dumps(out))
`, { dir, env });
  assert.deepEqual(out.normal, { seed: 2, index: 1, score: 92 });
  assert.deepEqual(out.tie, { seed: 1, index: 0, score: 90 });
  assert.deepEqual(out.bad, { seed: 15, index: 4, score: 70 });
  assert.deepEqual(out.all_bad, { seed: 21, index: 0, score: null });
  assert.deepEqual(out.empty, { seed: null, index: -1, score: null });
  assert.deepEqual(out.fixed_seeds, [123, 124, 125]);
  assert.equal(out.fixed_seeds[0], 123);
  assert.equal(new Set(out.wrapped_seeds).size, 3);
  assert.ok(out.wrapped_seeds.every((s) => Number.isInteger(s) && s >= 0));
  assert.equal(out.random_seeds.length, 4);
  assert.equal(new Set(out.random_seeds).size, 4);
  assert.deepEqual(out.time_ok, [true, false, false]);
  assert.deepEqual(out.scores, [null, null, null, null, null, 0, 88.5]);
});

test('试稿编排：低成本参数、异常/缺分回退、时间预算减少试稿、清理自己的试稿文件并恢复参数', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir, { TOOLS_DIR: TOOLS, TEST_DIR: dir });
  const out = runPyJson(`
import json, os, sys, types
sys.path.insert(0, os.environ["TOOLS_DIR"])
import draw_hq2 as hq2
base = os.environ["TEST_DIR"]

def make_args(**over):
    a = types.SimpleNamespace(seed=123, steps=20, no_hires=False, face=True, hand=True,
                              upscale=True, no_upscale=False, tag="hq2", check=False,
                              check_style="standard", deadline=100.0, draft_variants=3)
    for k, v in over.items(): setattr(a, k, v)
    return a

def run_case(name, scores, clock_step=1.0, deadline=100.0, first_raise=None, seed=123):
    work = os.path.join(base, name); os.makedirs(work, exist_ok=True)
    keep = os.path.join(work, "keep.png"); open(keep, "wb").write(b"K")
    calls = []
    state = {"i": 0, "t": 0.0}
    def clock(): return state["t"]
    def run_fn(a):
        idx = state["i"]; state["i"] += 1
        calls.append({"seed": a.seed, "no_hires": a.no_hires, "steps": a.steps, "face": a.face,
                      "hand": a.hand, "upscale": a.upscale, "no_upscale": a.no_upscale,
                      "tag": a.tag, "check": a.check, "deadline": a.deadline})
        state["t"] += clock_step
        if first_raise is not None and idx == first_raise:
            raise RuntimeError("等图超时 prompt_id=x")
        p = os.path.join(work, "draft-%d.png" % idx); open(p, "wb").write(b"D")
        return {"path": p, "files": [p], "check": scores[idx] if idx < len(scores) else None}
    a = make_args(draft_variants=3, seed=seed, deadline=deadline)
    info = hq2.prepare_drafts(a, run_fn=run_fn, clock=clock, log=lambda *_: None)
    return {"info": info, "calls": calls, "a": {"seed": a.seed, "steps": a.steps, "face": a.face,
            "hand": a.hand, "upscale": a.upscale, "no_hires": a.no_hires, "no_upscale": a.no_upscale,
            "tag": a.tag, "check": a.check, "deadline": a.deadline},
            "drafts_left": [f for f in os.listdir(work) if f.startswith("draft-")],
            "keep": os.path.exists(keep)}

normal = run_case("normal", [80, 91, 77])
missing = run_case("missing", [None, "bad", 70.0])
failure = run_case("failure", [None, None, 99], first_raise=1)
budget = run_case("budget", [88, 99, 99], clock_step=4.0, deadline=10.0)
no_time = run_case("notime", [99, 99, 99], clock_step=0.0, deadline=3.0)
skip_one = hq2.prepare_drafts(make_args(draft_variants=1), run_fn=lambda a: (_ for _ in ()).throw(AssertionError("不应调用")))
all_bad = run_case("allbad", [None, None, None])
print(json.dumps({"normal": normal, "missing": missing, "failure": failure, "budget": budget,
                  "no_time": no_time, "skip_one": skip_one, "all_bad": all_bad}))
`, { dir, env });
  // 正常三张：参数临时改对、恢复原参数、a.seed 换最高分、清理试稿文件且无关文件保留
  assert.deepEqual(out.normal.info, { variants: 3, chosen_seed: 124, scores: [80, 91, 77] });
  assert.equal(out.normal.calls.length, 3);
  for (const c of out.normal.calls) {
    assert.equal(c.no_hires, true);
    assert.equal(c.steps, 12);
    assert.equal(c.face, false);
    assert.equal(c.hand, false);
    assert.equal(c.upscale, false);
    assert.equal(c.no_upscale, true);
    assert.equal(c.tag, 'hq2_draft');
    assert.equal(c.check, true);
  }
  assert.deepEqual(out.normal.calls.map((c) => c.seed), [123, 124, 125]);
  assert.deepEqual(out.normal.a, {
    seed: 124, steps: 20, face: true, hand: true, upscale: true, no_hires: false,
    no_upscale: false, tag: 'hq2', check: false, deadline: 100,
  });
  assert.deepEqual(out.normal.drafts_left, []);
  assert.equal(out.normal.keep, true, '必须保留无关文件');

  // 分数缺失/异常按有效分最高者选，回退到第三张
  assert.deepEqual(out.missing.info, { variants: 3, chosen_seed: 125, scores: [null, null, 70] });

  // 某张异常只记录缺失分，按顺序回退到第一张
  assert.equal(out.failure.info.variants, 2);
  assert.equal(out.failure.info.chosen_seed, 123);
  assert.deepEqual(out.failure.info.scores, [null, null]);
  assert.deepEqual(out.failure.drafts_left, []);
  assert.equal(out.failure.keep, true);

  // 时间预算不足：只跑第一张就停，不抛错，但已选出的 seed 生效
  assert.equal(out.budget.info.variants, 1);
  assert.equal(out.budget.info.chosen_seed, 123);
  assert.deepEqual(out.budget.a, {
    seed: 123, steps: 20, face: true, hand: true, upscale: true, no_hires: false,
    no_upscale: false, tag: 'hq2', check: false, deadline: 10,
  });
  assert.equal(out.budget.drafts_left.length, 0);

  // 剩余时间 <= 5 秒：跳过试稿，保留原 seed，不失败
  assert.deepEqual(out.no_time.info, { variants: 0, chosen_seed: 123, scores: [] });
  assert.deepEqual(out.no_time.calls, []);
  assert.deepEqual(out.no_time.a, {
    seed: 123, steps: 20, face: true, hand: true, upscale: true, no_hires: false,
    no_upscale: false, tag: 'hq2', check: false, deadline: 3,
  });

  // N=1 直接关闭，不调用任务
  assert.deepEqual(out.skip_one, { variants: 0, chosen_seed: 123, scores: [] });

  // 全部缺分：按顺序回退到第一张
  assert.deepEqual(out.all_bad.info, { variants: 3, chosen_seed: 123, scores: [null, null, null] });
});

test('draw_hq2 CLI：--draft-variants 1..6 生效，超范围由 argparse 报错', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir);
  for (const bad of ['0', '7', '-1', 'abc']) {
    const r = runTool(['tools/draw_hq2.py', '--prompt', 'x', '--draft-variants', bad], { env, cwd: ROOT });
    assert.equal(r.status, 2, '参数 ' + bad + ' 应报错：' + r.stderr + r.stdout);
    assert.match(String(r.stderr || '') + String(r.stdout || ''), /draft-variants|invalid choice|invalid int|invalid/i);
  }
  const h = runTool(['tools/draw_hq2.py', '--help'], { env, cwd: ROOT });
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /--draft-variants/);
});

test('不触碰真实 state：台账/租约均落在临时目录，锁与租约文件结束即清理', { skip: PY_SKIP }, (t) => {
  const dir = tmpDir(t);
  const env = baseEnv(dir);
  const out = runPyJson(`
import json, os, sys
sys.path.insert(0, os.environ["TOOLS_DIR"])
import draw_jobs as dj, gpu_lease as gl
print(json.dumps({"jobs": str(dj.resolve_jobs_file()), "lease": str(gl.resolve_lease_file()),
                  "tmp": os.environ["TEST_DIR"]}))
`, { dir, env: { ...env, TOOLS_DIR: TOOLS, TEST_DIR: dir } });
  assert.equal(out.jobs, env.QQB_DRAW_JOBS_FILE);
  assert.equal(out.lease, env.QQB_GPU_LEASE_FILE);
  assert.ok(out.jobs.startsWith(dir) && out.lease.startsWith(dir));
  assert.ok(!out.jobs.startsWith(path.join(ROOT, 'state')));
  assert.ok(!out.lease.startsWith(path.join(ROOT, 'state')));
  assert.deepEqual(realStateSnapshot(), STATE_BEFORE, '测试不应改动真实 state/draw-jobs.jsonl 或 state/gpu-lease.json');
});

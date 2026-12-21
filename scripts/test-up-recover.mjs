#!/usr/bin/env node
// 离线回归测试：tools/draw_jobs.py
// 覆盖：对账前20轮转防饥饿、活跃进程任务跳过、原子下载、pending 子命令、错误分类。
// 全程使用合成台账与 mock，不联网、不调用真实 ComfyUI，不生成真实图片。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JOBS_SCRIPT = path.join(ROOT, 'tools', 'draw_jobs.py');

function probePython(cmd) {
  const probe = spawnSync(cmd, ['-B', '-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (probe.error || probe.status !== 0) return null;
  const exe = String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  return exe && fs.existsSync(exe) ? exe : null;
}

function expandWindowsVars(text) {
  return text.replace(/%([^%]+)%/g, (whole, name) => process.env[name] || whole);
}

function pythonCandidates() {
  const list = [];
  if (process.env.PYTHON) list.push(process.env.PYTHON);
  if (process.platform === 'win32') {
    list.push('python', 'python3', 'py');
    // spawnSync 不能直接执行 .cmd/.bat 包装脚本；用 where 找到后展开成真实解释器
    for (const name of ['python', 'python3']) {
      const res = spawnSync('where', [name], { encoding: 'utf8' });
      if (res.error || res.status !== 0) continue;
      for (const line of String(res.stdout || '').split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate) list.push(candidate);
      }
    }
  } else {
    list.push('python3', 'python');
  }
  return list;
}

function findPython() {
  const seen = new Set();
  for (const candidate of pythonCandidates()) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (/\.(cmd|bat)$/i.test(candidate)) {
      try {
        const text = expandWindowsVars(fs.readFileSync(candidate, 'utf8'));
        const match = text.match(/"([^"\r\n]*python(?:3)?\.exe)"/i) || text.match(/([A-Za-z]:\\[^\s"\r\n]*python(?:3)?\.exe)/i);
        if (match) {
          const real = probePython(match[1]);
          if (real) return real;
        }
      } catch {
        // 包装脚本不可读时继续尝试下一个候选
      }
      continue;
    }
    const real = probePython(candidate);
    if (real) return real;
  }
  throw new Error('找不到可用的 Python 3 解释器（可用 PYTHON 环境变量指定）');
}

const PY = findPython();
const PY_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' };

function runPython(code, extraEnv = {}) {
  const res = spawnSync(PY, ['-B', '-'], {
    input: code,
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...PY_ENV, ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error('Python 进程失败（status=' + res.status + '）\nstdout: ' + (res.stdout || '') + '\nstderr: ' + (res.stderr || ''));
  }
  const text = String(res.stdout || '').trim();
  const last = text.split(/\r?\n/).filter(Boolean).pop() || '{}';
  let payload;
  try {
    payload = JSON.parse(last);
  } catch (err) {
    throw new Error('Python 输出不是 JSON：' + text);
  }
  if (!payload.ok) throw new Error('Python 断言失败：' + JSON.stringify(payload));
  return payload;
}

function runCli(args, extraEnv = {}) {
  const res = spawnSync(PY, ['-B', JOBS_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...PY_ENV, ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return res;
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function pyHeader() {
  return [
    'import json, os, sys',
    "sys.path.insert(0, os.path.join(os.environ['TEST_ROOT'], 'tools'))",
    'import draw_jobs',
    "TMP = os.environ['TEST_TMP']",
    '',
    'def seed(path, rows):',
    "    with open(path, 'w', encoding='utf-8', newline='\\n') as f:",
    '        for r in rows:',
    "            f.write(json.dumps(r, ensure_ascii=False) + '\\n')",
    '',
    '',
  ].join('\n');
}

const tmpBase = fs.existsSync(path.join(ROOT, '.dispatch-tmp')) ? path.join(ROOT, '.dispatch-tmp') : os.tmpdir();
fs.mkdirSync(tmpBase, { recursive: true });
const WORK = fs.mkdtempSync(path.join(tmpBase, 'test-up-recover-'));
const ENV = { TEST_ROOT: ROOT, TEST_TMP: WORK };

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('classify_job_error 区分可恢复 timeout 与明确 failed', () => {
  const code = [
    'import json, os, socket, sys, urllib.error, http.client',
    "sys.path.insert(0, os.path.join(os.environ['TEST_ROOT'], 'tools'))",
    'import draw_jobs',
    'cases = [',
    "    ('TimeoutError', TimeoutError('timed out'), 'timeout'),",
    "    ('socket.timeout', socket.timeout('read timed out'), 'timeout'),",
    "    ('ConnectionResetError', ConnectionResetError('connection reset by peer'), 'timeout'),",
    "    ('ConnectionRefusedError', ConnectionRefusedError('connection refused'), 'timeout'),",
    "    ('BrokenPipeError', BrokenPipeError('broken pipe'), 'timeout'),",
    "    ('URLError', urllib.error.URLError('断链'), 'timeout'),",
    "    ('HTTP503', urllib.error.HTTPError('http://x', 503, 'Service Unavailable', {}, None), 'timeout'),",
    "    ('RemoteDisconnected', http.client.RemoteDisconnected('remote end closed connection'), 'timeout'),",
    "    ('IncompleteRead', http.client.IncompleteRead(b'abc', 10), 'timeout'),",
    "    ('JSONDecodeError', json.JSONDecodeError('Expecting value', '', 0), 'timeout'),",
    "    ('wait_timeout', RuntimeError('等图超时 prompt_id=x，先核对队列和历史，勿重复提交。'), 'timeout'),",
    "    ('download_interrupt', RuntimeError('下载中断：连接被重置'), 'timeout'),",
    "    ('HTTP404', urllib.error.HTTPError('http://x', 404, 'Not Found', {}, None), 'failed'),",
    "    ('exec_failed', RuntimeError('ComfyUI 执行失败：{\"status_str\":\"error\"}'), 'failed'),",
    "    ('no_image', RuntimeError('ComfyUI 跑完了但没出图（SaveImage 没接上？）'), 'failed'),",
    "    ('ValueError', ValueError('bad payload'), 'failed'),",
    ']',
    'fails = []',
    'for name, exc, expected in cases:',
    '    got = draw_jobs.classify_job_error(exc)',
    '    if got not in ("timeout", "failed") or got != expected:',
    '        fails.append([name, expected, got])',
    'try:',
    '    try:',
    "        raise ConnectionResetError('reset')",
    '    except ConnectionResetError as inner:',
    "        raise RuntimeError('history 请求异常') from inner",
    'except Exception as outer:',
    '    got = draw_jobs.classify_job_error(outer)',
    '    if got != "timeout":',
    '        fails.append(["chained_network", "timeout", got])',
    'if fails:',
    '    print(json.dumps({"ok": False, "fails": fails}, ensure_ascii=False))',
    '    sys.exit(1)',
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  runPython(code, ENV);
});

test('reconcile 前20个坏任务不再饿死后面的任务', () => {
  const code = pyHeader() + [
    "race_file = os.path.join(TMP, 'starvation.jsonl')",
    "rows = [{'id': 'j%02d' % i, 'prompt_id': 'p%02d' % i, 'status': 'timeout', 'at': 1000 + i, 'out_dir': os.path.join(TMP, 'out-star')} for i in range(25)]",
    'seed(race_file, rows)',
    "completed = {'p%02d' % i for i in range(20, 25)}",
    'calls = []',
    'def fetch(pid):',
    '    calls.append(pid)',
    '    if pid in completed:',
    "        return {pid: {'status': {'status_str': 'success', 'completed': True}, 'outputs': {'9': {'images': [{'filename': pid + '.png', 'subfolder': '', 'type': 'output'}]}}}}",
    '    return {}',
    'def download(comfy_url, img, out_dir, timeout=None):',
    '    os.makedirs(out_dir, exist_ok=True)',
    "    dst = os.path.join(out_dir, img['filename'])",
    "    with open(dst, 'wb') as f:",
    "        f.write(b'png:' + img['filename'].encode())",
    '    return dst',
    'res1 = draw_jobs.reconcile_pending(file=race_file, fetch=fetch, download=download, budget_ms=20000, max_jobs=20, stamp=False, is_pid_alive=lambda p: False)',
    "assert len(calls) == 20, ('首轮应最多查 20 个', len(calls))",
    "assert res1 == [], ('首轮前 20 个都没完成，不应有结果', res1)",
    'res2 = draw_jobs.reconcile_pending(file=race_file, fetch=fetch, download=download, budget_ms=20000, max_jobs=20, stamp=False, is_pid_alive=lambda p: False)',
    "got = sorted(r['prompt_id'] for r in res2)",
    "assert got == sorted(completed), ('第二轮应轮到后 5 个任务', got)",
    'jobs = {j["id"]: j for j in draw_jobs.load_jobs(race_file)}',
    "assert all(jobs['j%02d' % i]['status'] == 'reconciled' for i in range(20, 25)), '后 5 个应为 reconciled'",
    "assert all(jobs['j%02d' % i]['status'] == 'timeout' for i in range(0, 20)), '前 20 个仍应 pending'",
    "assert any(j.get('reconcile_at') for j in jobs.values()), '应记录 reconcile_at 轮转书签'",
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  runPython(code, ENV);
});

test('reconcile 跳过活跃进程任务，保留原状态且不重复取图', () => {
  const code = pyHeader() + [
    "alive_file = os.path.join(TMP, 'alive.jsonl')",
    'seed(alive_file, [',
    "    {'id': 'alive', 'prompt_id': 'p-alive', 'pid': os.getpid(), 'status': 'timeout', 'out_dir': os.path.join(TMP, 'out-alive')},",
    "    {'id': 'dead', 'prompt_id': 'p-dead', 'pid': 2147483646, 'status': 'timeout', 'out_dir': os.path.join(TMP, 'out-alive')},",
    "    {'id': 'nopid', 'prompt_id': 'p-nopid', 'status': 'timeout', 'out_dir': os.path.join(TMP, 'out-alive')},",
    '])',
    'calls = []',
    'def fetch(pid):',
    '    calls.append(pid)',
    "    return {pid: {'status': {'status_str': 'success', 'completed': True}, 'outputs': {'9': {'images': [{'filename': pid + '.png', 'subfolder': '', 'type': 'output'}]}}}}",
    'def download(comfy_url, img, out_dir, timeout=None):',
    '    os.makedirs(out_dir, exist_ok=True)',
    "    dst = os.path.join(out_dir, img['filename'])",
    "    with open(dst, 'wb') as f:",
    "        f.write(b'png:' + img['filename'].encode())",
    '    return dst',
    'res = draw_jobs.reconcile_pending(file=alive_file, fetch=fetch, download=download, budget_ms=20000, stamp=False)',
    "assert 'p-alive' not in calls, ('活跃进程任务不应被查询', calls)",
    "assert sorted(calls) == ['p-dead', 'p-nopid'], ('只应查询已退出/无 pid 的任务', calls)",
    "alive = draw_jobs.get_job('alive', alive_file)",
    "assert alive is not None and alive['status'] == 'timeout', ('活跃进程任务应保留', alive)",
    "assert not alive.get('files'), '活跃进程任务不应被对账写入文件'",
    "assert not alive.get('reconcile_at'), '活跃进程任务不应消耗对账尝试'",
    "assert sorted(r['prompt_id'] for r in res) == ['p-dead', 'p-nopid'], res",
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  runPython(code, ENV);
});

test('reconcile 下载中断后保持 pending，下次可恢复', () => {
  const code = pyHeader() + [
    "flaky_file = os.path.join(TMP, 'flaky.jsonl')",
    "seed(flaky_file, [{'id': 'flaky', 'prompt_id': 'p-flaky', 'status': 'timeout', 'out_dir': os.path.join(TMP, 'out-flaky')}])",
    'attempts = [0]',
    'def fetch(pid):',
    "    return {pid: {'status': {'status_str': 'success', 'completed': True}, 'outputs': {'9': {'images': [{'filename': 'flaky.png', 'subfolder': '', 'type': 'output'}]}}}}",
    'def flaky_download(comfy_url, img, out_dir, timeout=None):',
    '    attempts[0] += 1',
    '    if attempts[0] == 1:',
    "        raise ConnectionResetError('connection reset during download')",
    '    os.makedirs(out_dir, exist_ok=True)',
    "    dst = os.path.join(out_dir, img['filename'])",
    "    with open(dst, 'wb') as f:",
    "        f.write(b'complete-png')",
    '    return dst',
    'res_fail = draw_jobs.reconcile_pending(file=flaky_file, fetch=fetch, download=flaky_download, budget_ms=20000, stamp=False, is_pid_alive=lambda p: False)',
    "assert res_fail == [], ('首次下载中断不应标记 reconciled', res_fail)",
    "job = draw_jobs.get_job('flaky', flaky_file)",
    "assert job['status'] == 'timeout' and not job.get('files'), ('应保持 pending', job)",
    'res_ok = draw_jobs.reconcile_pending(file=flaky_file, fetch=fetch, download=flaky_download, budget_ms=20000, stamp=False, is_pid_alive=lambda p: False)',
    "assert len(res_ok) == 1 and res_ok[0]['prompt_id'] == 'p-flaky', res_ok",
    "assert draw_jobs.get_job('flaky', flaky_file)['status'] == 'reconciled', '第二次应恢复为 reconciled'",
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  runPython(code, ENV);
});

test('download_image 原子落盘：中断/截断不产最终文件，同名不覆盖', () => {
  const code = pyHeader() + [
    "out_dir = os.path.join(TMP, 'atomic-out')",
    'class FakeResp:',
    "    def __init__(self, data=b'', headers=None, error=None):",
    '        self.data = data',
    '        self.headers = headers or {}',
    '        self.error = error',
    '    def __enter__(self):',
    '        return self',
    '    def __exit__(self, *args):',
    '        return False',
    '    def read(self):',
    '        if self.error is not None:',
    '            raise self.error',
    '        return self.data',
    'fails = []',
    'def urlopen_reset(req, timeout=None):',
    "    return FakeResp(headers={'Content-Length': '10'}, error=ConnectionResetError('reset'))",
    'def urlopen_short(req, timeout=None):',
    "    return FakeResp(data=b'abc', headers={'Content-Length': '100'})",
    'try:',
    '    draw_jobs.urllib.request.urlopen = urlopen_reset',
    '    try:',
    "        draw_jobs.download_image('http://127.0.0.1:9', {'filename': 'cat.png'}, out_dir, timeout=1)",
    "        fails.append('reset should raise')",
    '    except ConnectionResetError:',
    '        pass',
    '    if os.listdir(out_dir):',
    "        fails.append('reset left files: %r' % os.listdir(out_dir))",
    '    draw_jobs.urllib.request.urlopen = urlopen_short',
    '    try:',
    "        draw_jobs.download_image('http://127.0.0.1:9', {'filename': 'dog.png'}, out_dir, timeout=1)",
    "        fails.append('short should raise')",
    '    except Exception as exc:',
    "        if draw_jobs.classify_job_error(exc) != 'timeout':",
    "            fails.append('short classified %s' % type(exc).__name__)",
    '    if os.listdir(out_dir):',
    "        fails.append('short left files: %r' % os.listdir(out_dir))",
    '    payload1 = b"\\x89PNG\\r\\n\\x1a\\nfirst"',
    '    payload2 = b"\\x89PNG\\r\\n\\x1a\\nsecond"',
    '    state = [payload1]',
    '    def urlopen_ok(req, timeout=None):',
    '        return FakeResp(data=state[0], headers={"Content-Length": str(len(state[0]))})',
    '    draw_jobs.urllib.request.urlopen = urlopen_ok',
    "    p1 = draw_jobs.download_image('http://127.0.0.1:9', {'filename': 'cat.png'}, out_dir, timeout=1)",
    '    state[0] = payload2',
    "    p2 = draw_jobs.download_image('http://127.0.0.1:9', {'filename': 'cat.png'}, out_dir, timeout=1)",
    "    if os.path.basename(p1) != 'cat.png' or os.path.basename(p2) != 'cat_1.png':",
    "        fails.append('names %r %r' % (p1, p2))",
    "    if open(p1, 'rb').read() != payload1 or open(p2, 'rb').read() != payload2:",
    "        fails.append('content mismatch')",
    "    leftovers = [n for n in os.listdir(out_dir) if n.startswith('.') or n.endswith('.tmp')]",
    "    if leftovers:",
    "        fails.append('tmp leftovers: %r' % leftovers)",
    'finally:',
    '    pass',
    'if fails:',
    '    print(json.dumps({"ok": False, "fails": fails}, ensure_ascii=False))',
    '    sys.exit(1)',
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  runPython(code, ENV);
});

test('pending 子命令兼容 status --pending，支持 --json/--file/env', () => {
  const ledger = path.join(WORK, 'cli-jobs.jsonl');
  const rows = [
    { id: 'a1', status: 'submitted', prompt_id: 'pa1', at: 1 },
    { id: 'a2', status: 'timeout', prompt_id: 'pa2', at: 2 },
    { id: 'a3', status: 'completed', prompt_id: 'pa3', at: 3, files: ['x.png'] },
    { id: 'a4', status: 'failed', prompt_id: 'pa4', at: 4, error: 'boom' },
  ];
  fs.writeFileSync(ledger, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const r1 = runCli(['pending', '--json', '--file', ledger]);
  assert(r1.status === 0, 'pending --json 应成功: ' + r1.stderr);
  let out = JSON.parse(r1.stdout.trim());
  assert(out.jobs.map((j) => j.id).sort().join(',') === 'a1,a2', 'pending 应只返回未完成任务: ' + r1.stdout);
  assert(out.pending === 2, 'pending 计数应为 2');

  const r2 = runCli(['status', '--pending', '--json', '--file', ledger]);
  assert(r2.status === 0, 'status --pending --json 应成功: ' + r2.stderr);
  const out2 = JSON.parse(r2.stdout.trim());
  assert(out2.jobs.map((j) => j.id).sort().join(',') === 'a1,a2', 'status --pending 应与 pending 一致');
  assert(out2.pending === 2, 'status --pending 计数应为 2');

  const r3 = runCli(['--file', ledger, 'pending', '--json']);
  assert(r3.status === 0, '全局 --file 应兼容: ' + r3.stderr);
  assert(JSON.parse(r3.stdout.trim()).jobs.map((j) => j.id).sort().join(',') === 'a1,a2', '全局 --file 结果一致');

  const r4 = runCli(['pending', '--json'], { QQB_DRAW_JOBS_FILE: ledger });
  assert(r4.status === 0, 'env QQB_DRAW_JOBS_FILE 应兼容: ' + r4.stderr);
  assert(JSON.parse(r4.stdout.trim()).jobs.map((j) => j.id).sort().join(',') === 'a1,a2', 'env 结果一致');

  const r5 = runCli(['pending', '--file', ledger]);
  assert(r5.status === 0, 'pending 文本输出应成功: ' + r5.stderr);
  assert(r5.stdout.includes('a1') && r5.stdout.includes('a2'), 'pending 文本应包含未完成任务');
  assert(!r5.stdout.includes('a3') && !r5.stdout.includes('a4'), 'pending 文本不应包含已完成/失败任务');
});

test('reconcile 子命令跳过活跃进程任务（不发起查询）', () => {
  const ledger = path.join(WORK, 'cli-alive.jsonl');
  const row = { id: 'live', status: 'timeout', prompt_id: 'p-live', pid: process.pid, at: 1, out_dir: path.join(WORK, 'out-cli') };
  fs.writeFileSync(ledger, JSON.stringify(row) + '\n', 'utf8');
  const r = runCli(['reconcile', '--json', '--comfy-url', 'http://127.0.0.1:9', '--budget-ms', '1000', '--file', ledger]);
  assert(r.status === 0, 'reconcile --json 应成功: ' + r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert(Array.isArray(out.reconciled) && out.reconciled.length === 0, '活跃进程任务不应被对账取图');
  const st = runCli(['status', '--json', '--file', ledger]);
  const job = JSON.parse(st.stdout.trim()).jobs[0];
  assert(job.status === 'timeout', '活跃进程任务状态应保留');
  assert(!job.reconcile_at, '活跃进程任务不应留下对账尝试记录');
});

let passed = 0;
const failures = [];
try {
  for (const [name, fn] of tests) {
    try {
      fn();
      passed += 1;
      process.stdout.write('ok - ' + name + '\n');
    } catch (err) {
      failures.push([name, err]);
      process.stdout.write('not ok - ' + name + '\n');
    }
  }
} finally {
  fs.rmSync(WORK, { recursive: true, force: true });
}
if (failures.length) {
  for (const [name, err] of failures) {
    process.stderr.write('\n[FAIL] ' + name + '\n' + (err && err.stack ? err.stack : String(err)) + '\n');
  }
  process.exit(1);
}
process.stdout.write('全部通过：' + passed + ' 项离线检查\n');

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmpRoot = path.join(root, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const runDir = path.join(tmpRoot, `test-four-3g-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
fs.mkdirSync(runDir, { recursive: true });
const probePath = path.join(runDir, 'probe.py');
const probeSource = String.raw`import importlib.util
import json
import os
import sys
import threading
from pathlib import Path

sys.dont_write_bytecode = True

root = Path(sys.argv[1]).resolve()
work = Path(sys.argv[2]).resolve()
work.mkdir(parents=True, exist_ok=True)

spec = importlib.util.spec_from_file_location('draw_jobs_under_test', root / 'tools' / 'draw_jobs.py')
dj = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dj)


def place_file(img, out_dir, payload=None):
    base = os.path.basename(img.get('filename') or 'img.png')
    stem, ext = os.path.splitext(base)
    k = 0
    while True:
        name = base if k == 0 else '%s_%d%s' % (stem, k, ext)
        path = os.path.join(out_dir, name)
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            k += 1
            continue
        with os.fdopen(fd, 'wb') as f:
            f.write(payload if payload is not None else base.encode('utf-8'))
        return path


def make_history(pid, names):
    return {pid: {'status': {'status_str': 'success'}, 'outputs': {
        '9': {'images': [{'filename': n, 'subfolder': '', 'type': 'output'} for n in names]}
    }}}


def disk_names(out_dir):
    return sorted(os.listdir(out_dir))


# --- test 1: partial failure then retry does not redownload ---
out1 = work / 'out-partial'
out1.mkdir(parents=True, exist_ok=True)
keep = out1 / 'keep.png'
keep.write_bytes(b'keep-me')
jobs1 = work / 'jobs-partial.jsonl'
job1 = 'dj-partial'
dj.append_job({'id': job1, 'prompt_id': 'p1', 'status': 'submitted', 'engine': 'flow',
               'base': 'base', 'out_dir': str(out1)}, file=jobs1)
hist1 = make_history('p1', ['a.png', 'b.png'])
fetch1 = lambda pid: hist1

calls1 = []
def dl1(comfy_url, img, out_dir, timeout):
    calls1.append(img['filename'])
    if img['filename'] == 'b.png':
        raise RuntimeError('simulated second image download failure')
    return place_file(img, out_dir)

r1 = dj.reconcile_pending(file=jobs1, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                          fetch=fetch1, download=dl1, stamp=False,
                          is_pid_alive=lambda p: False)
assert r1 == [], r1
assert calls1 == ['a.png', 'b.png'], calls1
j1 = dj.get_job(job1, file=jobs1)
assert j1['status'] == 'submitted', j1
assert disk_names(out1) == ['a.png', 'keep.png'], disk_names(out1)
assert (out1 / 'a.png').read_bytes() == b'a.png'
assert keep.read_bytes() == b'keep-me'

calls1b = []
def dl1b(comfy_url, img, out_dir, timeout):
    calls1b.append(img['filename'])
    raise RuntimeError('still failing')
r1b = dj.reconcile_pending(file=jobs1, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                           fetch=fetch1, download=dl1b, stamp=False,
                           is_pid_alive=lambda p: False)
assert r1b == [], r1b
assert calls1b == ['b.png'], calls1b
assert disk_names(out1) == ['a.png', 'keep.png'], disk_names(out1)

calls2 = []
def dl2(comfy_url, img, out_dir, timeout):
    calls2.append(img['filename'])
    return place_file(img, out_dir)

r2 = dj.reconcile_pending(file=jobs1, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                          fetch=fetch1, download=dl2, stamp=False,
                          is_pid_alive=lambda p: False)
assert calls2 == ['b.png'], calls2
assert len(r2) == 1, r2
assert r2[0]['status'] == 'reconciled', r2
assert [os.path.basename(p) for p in r2[0]['files']] == ['a.png', 'b.png'], r2[0]['files']
assert disk_names(out1) == ['a.png', 'b.png', 'keep.png'], disk_names(out1)
assert keep.read_bytes() == b'keep-me'
assert (out1 / 'a.png').read_bytes() == b'a.png'
j1 = dj.get_job(job1, file=jobs1)
assert j1['status'] == 'reconciled', j1
assert [os.path.basename(p) for p in j1['files']] == ['a.png', 'b.png'], j1['files']

# --- test 2: BaseException crash mid-batch then retry ---
out2 = work / 'out-crash'
out2.mkdir(parents=True, exist_ok=True)
jobs2 = work / 'jobs-crash.jsonl'
job2 = 'dj-crash'
dj.append_job({'id': job2, 'prompt_id': 'p2', 'status': 'submitted', 'engine': 'flow',
               'base': 'base', 'out_dir': str(out2)}, file=jobs2)
hist2 = make_history('p2', ['c.png', 'd.png'])
fetch2 = lambda pid: hist2

class Crash(BaseException):
    pass

calls_crash = []
def dl_crash(comfy_url, img, out_dir, timeout):
    calls_crash.append(img['filename'])
    if img['filename'] == 'd.png':
        raise Crash('simulated process crash')
    return place_file(img, out_dir)

crashed = False
try:
    dj.reconcile_pending(file=jobs2, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                         fetch=fetch2, download=dl_crash, stamp=False,
                         is_pid_alive=lambda p: False)
except Crash:
    crashed = True
assert crashed, 'crash was not propagated'
assert calls_crash == ['c.png', 'd.png'], calls_crash
assert disk_names(out2) == ['c.png'], disk_names(out2)
assert dj.get_job(job2, file=jobs2)['status'] == 'submitted'

calls_after_crash = []
def dl_after_crash(comfy_url, img, out_dir, timeout):
    calls_after_crash.append(img['filename'])
    return place_file(img, out_dir)
r_crash = dj.reconcile_pending(file=jobs2, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                               fetch=fetch2, download=dl_after_crash, stamp=False,
                               is_pid_alive=lambda p: False)
assert calls_after_crash == ['d.png'], calls_after_crash
assert len(r_crash) == 1 and r_crash[0]['status'] == 'reconciled', r_crash
assert [os.path.basename(p) for p in r_crash[0]['files']] == ['c.png', 'd.png'], r_crash[0]['files']
assert disk_names(out2) == ['c.png', 'd.png'], disk_names(out2)

# --- test 3: concurrent reconcile on same job ---
out3 = work / 'out-concurrent'
out3.mkdir(parents=True, exist_ok=True)
jobs3 = work / 'jobs-concurrent.jsonl'
job3 = 'dj-concurrent'
dj.append_job({'id': job3, 'prompt_id': 'p3', 'status': 'submitted', 'engine': 'flow',
               'base': 'base', 'out_dir': str(out3)}, file=jobs3)
hist3 = make_history('p3', ['e.png', 'f.png'])
fetch3 = lambda pid: hist3
started = threading.Event()
release = threading.Event()
calls_worker = []

def dl_slow(comfy_url, img, out_dir, timeout):
    calls_worker.append(img['filename'])
    if len(calls_worker) == 1:
        started.set()
        assert release.wait(5), 'release timeout'
    return place_file(img, out_dir)

worker_result = {}
worker_error = []
def worker():
    try:
        worker_result['value'] = dj.reconcile_pending(
            file=jobs3, comfy_url='http://127.0.0.1:1', budget_ms=5000,
            fetch=fetch3, download=dl_slow, stamp=False, is_pid_alive=lambda p: False)
    except BaseException as exc:
        worker_error.append(repr(exc))

t = threading.Thread(target=worker)
t.start()
assert started.wait(5), 'worker did not start downloading'
calls_main = []
def dl_main(comfy_url, img, out_dir, timeout):
    calls_main.append(img['filename'])
    return place_file(img, out_dir)
r_main = dj.reconcile_pending(file=jobs3, comfy_url='http://127.0.0.1:1', budget_ms=5000,
                              fetch=fetch3, download=dl_main, stamp=False,
                              is_pid_alive=lambda p: False)
assert r_main == [], r_main
assert calls_main == [], calls_main
release.set()
t.join(10)
assert not t.is_alive(), 'worker thread did not finish'
assert not worker_error, worker_error
assert len(worker_result.get('value') or []) == 1, worker_result
assert calls_worker == ['e.png', 'f.png'], calls_worker
assert disk_names(out3) == ['e.png', 'f.png'], disk_names(out3)
j3 = dj.get_job(job3, file=jobs3)
assert j3['status'] == 'reconciled', j3

lock_leftovers = sorted(p.name for p in work.glob('*.lock'))
assert lock_leftovers == [], lock_leftovers

print(json.dumps({
    'ok': True,
    'tests': ['partial-retry', 'crash-retry', 'concurrent-single-owner'],
    'partial': {'first_run_calls': calls1, 'retry_calls': calls2,
                'files': [os.path.basename(p) for p in r2[0]['files']]},
    'crash': {'calls': calls_after_crash,
              'files': [os.path.basename(p) for p in r_crash[0]['files']]},
    'concurrent': {'worker_calls': calls_worker, 'main_calls': calls_main},
}, ensure_ascii=False))`;

try {
  fs.writeFileSync(probePath, probeSource, 'utf8');
  const env = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    QQB_DRAW_JOBS_FILE: path.join(runDir, 'unused-jobs.jsonl'),
  };
  delete env.COMFY_URL;
  const pythonArgs = ['-B', probePath, root, runDir];
  let run;
  if (process.platform === 'win32' && !process.env.PYTHON) {
    const cmd = ['python', ...pythonArgs]
      .map((part) => `"${String(part).replace(/"/g, '""')}"`)
      .join(' ');
    run = spawnSync(cmd, { shell: true, encoding: 'utf8', env, timeout: 60000, windowsHide: true });
  } else {
    run = spawnSync(process.env.PYTHON || 'python', pythonArgs, {
      encoding: 'utf8',
      env,
      timeout: 60000,
      windowsHide: true,
    });
  }
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error(`python probe failed (status=${run.status})\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  }
  const outLines = (run.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  assert.ok(outLines.length > 0, 'probe produced no output');
  const summary = JSON.parse(outLines[outLines.length - 1]);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.tests, ['partial-retry', 'crash-retry', 'concurrent-single-owner']);
  assert.deepEqual(summary.partial.first_run_calls, ['a.png', 'b.png']);
  assert.deepEqual(summary.partial.retry_calls, ['b.png']);
  assert.deepEqual(summary.partial.files, ['a.png', 'b.png']);
  assert.deepEqual(summary.crash.calls, ['d.png']);
  assert.deepEqual(summary.crash.files, ['c.png', 'd.png']);
  assert.deepEqual(summary.concurrent.worker_calls, ['e.png', 'f.png']);
  assert.deepEqual(summary.concurrent.main_calls, []);
  console.log('test-four-3g: PASS', JSON.stringify(summary));
} finally {
  fs.rmSync(runDir, { recursive: true, force: true });
}

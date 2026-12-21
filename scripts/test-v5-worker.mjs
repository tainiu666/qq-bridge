// v5 worker 离线验收：桩后端 + 桩脚本，不碰真实模型 / 服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { speakerSimilarityEres, speakerSimilarity, mosScore } from '../src/voice-worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const tmp = path.join(repoRoot, '.tmp', 'worker-test-'+process.pid);
const stubRoot = path.join(tmp, 'root', 'scripts');
const stub = path.join(tmp, 'backend.py');
const stubLog = path.join(tmp, 'stub.log');
const fallbackLog = path.join(tmp, 'fallback.log');

fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(stubRoot, { recursive: true });

function pickPython() {
  for (const c of [process.env.VOICE_TEST_PYTHON, 'python', 'python3', process.env.VOICE_CLONE_PY, 'F:/tts/gsv/Scripts/python.exe'].filter(Boolean)) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0) return c;
  }
  throw new Error('找不到 python');
}
const PY = pickPython();

fs.writeFileSync(stub, `
import json, os, time

def _log(ev, **kw):
    p = os.environ.get('VOICE_WORKER_STUB_LOG')
    if not p:
        return
    rec = {'ev': ev, 'pid': os.getpid()}
    rec.update(kw)
    with open(p, 'a', encoding='utf-8') as f:
        f.write(json.dumps(rec, ensure_ascii=False) + chr(10))

def load(kind):
    _log('load', kind=kind)
    return {'kind': kind}

def run(kind, model, params):
    _log('run', kind=kind)
    probe = str(params.get('ref') or params.get('file') or '')
    gens = [str(g) for g in (params.get('gens') or [])]
    tags = probe + ' ' + ' '.join(gens)
    if 'slow' in tags:
        time.sleep(float(os.environ.get('VOICE_WORKER_STUB_SLEEP', '1.5')))
    if 'crash' in tags:
        os._exit(7)
    if 'error' in tags:
        raise RuntimeError('stub boom')
    if kind == 'eres':
        return [{'file': os.path.basename(g), 'sim': 0.753} for g in gens]
    if kind == 'cam':
        return {'ok': True, 'ref': params.get('ref'), 'scores': [{'gen': g, 'score': 0.641} for g in gens]}
    return [{'file': os.path.basename(probe), 'ok': True, 'sig_mos': 3.1, 'bak_mos': 3.2, 'ovrl_mos': 3.0, 'p808_mos': 3.3}]
`, 'utf8');

fs.writeFileSync(path.join(stubRoot, 'voice-sim2.py'), `
import json, os, sys
p = os.environ.get('VOICE_WORKER_FALLBACK_LOG')
if p:
    with open(p, 'a', encoding='utf-8') as f:
        f.write('voice-sim2' + chr(10))
args = sys.argv[1:]
ref = args[args.index('--ref') + 1]
gens = [args[i + 1] for i, a in enumerate(args) if a == '--gen']
if 'crash' in os.path.basename(ref):
    print('script grief', file=sys.stderr)
    sys.exit(1)
print(json.dumps([{'file': os.path.basename(g), 'sim': 0.11} for g in gens]))
`, 'utf8');

fs.writeFileSync(path.join(stubRoot, 'voice-sim.py'), `
import json, os, sys
p = os.environ.get('VOICE_WORKER_FALLBACK_LOG')
if p:
    with open(p, 'a', encoding='utf-8') as f:
        f.write('voice-sim' + chr(10))
args = sys.argv[1:]
ref = args[args.index('--ref') + 1]
gens = [args[i + 1] for i, a in enumerate(args) if a == '--gen']
print(json.dumps({'ok': True, 'ref': ref, 'scores': [{'gen': g, 'score': 0.22} for g in gens]}))
`, 'utf8');

fs.writeFileSync(path.join(stubRoot, 'mos-score.py'), `
import json, os, sys
p = os.environ.get('VOICE_WORKER_FALLBACK_LOG')
if p:
    with open(p, 'a', encoding='utf-8') as f:
        f.write('mos-score' + chr(10))
print(json.dumps([{'file': os.path.basename(sys.argv[1]), 'ok': True, 'sig_mos': 2.1, 'bak_mos': 2.2, 'ovrl_mos': 2.0, 'p808_mos': 2.3}]))
`, 'utf8');

process.env.VOICE_WORKER_BACKEND = stub;
process.env.VOICE_WORKER_STUB_LOG = stubLog;
process.env.VOICE_WORKER_STUB_SLEEP = '1.5';
process.env.VOICE_WORKER_IDLE_MS = '300';
process.env.VOICE_WORKER_FALLBACK_LOG = fallbackLog;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EOL = String.fromCharCode(10);
function readEvents() {
  try {
    return fs.readFileSync(stubLog, 'utf8').split(EOL).filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
function readFallback() {
  try { return fs.readFileSync(fallbackLog, 'utf8').split(EOL).map((l) => l.trim()).filter(Boolean); } catch { return []; }
}
function clearFallback() { try { fs.writeFileSync(fallbackLog, ''); } catch {} }
function opts(extra = {}) { return { root: path.join(tmp, 'root'), pythonPath: PY, ...extra }; }
function pidsOf(events) { return [...new Set(events.map((e) => e.pid))]; }
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

clearFallback();

// 1. 复用 + 懒加载 + 异步串行 + 返回结构
const [rEres, rCam, rMos] = await Promise.all([
  speakerSimilarityEres('ref-a.wav', ['gen-a.wav', 'gen-b.wav'], opts()),
  speakerSimilarity('ref-a.wav', ['gen-a.wav'], opts()),
  mosScore('audio-a.wav', opts()),
]);
assert.deepEqual(rEres, { ok: true, scores: [{ score: 0.753, file: 'gen-a.wav' }, { score: 0.753, file: 'gen-b.wav' }] });
assert.deepEqual(rCam, { ok: true, scores: [{ gen: 'gen-a.wav', score: 0.641 }] });
assert.deepEqual(rMos, { ok: true, ovrl: 3, sig: 3.1, bak: 3.2, p808: 3.3 });
let ev = readEvents();
assert.deepEqual(ev.filter((e) => e.ev === 'run').map((e) => e.kind), ['eres', 'cam', 'mos'], '并发调用必须按调用顺序串行');
assert.equal(pidsOf(ev).length, 1, '三次调用复用同一个 worker 进程');
assert.deepEqual(ev.filter((e) => e.ev === 'load').map((e) => e.kind), ['eres', 'cam', 'mos'], '模型懒加载各一次');
assert.deepEqual(readFallback(), [], 'worker 成功时不应走脚本兜底');

// 2. 再次调用仍复用，模型不再加载
await speakerSimilarityEres('ref-b.wav', ['gen-c.wav'], opts());
await mosScore('audio-b.wav', opts());
ev = readEvents();
assert.equal(pidsOf(ev).length, 1, '后续调用继续复用同一 worker');
assert.equal(ev.filter((e) => e.ev === 'load').length, 3, '模型只加载一次');
assert.equal(ev.filter((e) => e.ev === 'run').length, 5);

// 3. 空闲退出后重建
await sleep(800);
const beforeIdle = pidsOf(readEvents())[0];
const rIdle = await mosScore('audio-idle.wav', opts());
assert.equal(rIdle.ok, true);
ev = readEvents();
const lastRun = ev.filter((e) => e.ev === 'run').at(-1);
assert.notEqual(lastRun.pid, beforeIdle, '空闲退出后下次调用应重建 worker');
assert.equal(ev.filter((e) => e.ev === 'load' && e.pid === lastRun.pid).length, 1, '新 worker 只懒加载用到的 MOS');

// 4. 超时回收 + 单次脚本兜底 + 重建
clearFallback();
const t0 = Date.now();
const rTimeout = await speakerSimilarityEres('ref-slow.wav', ['gen-a.wav'], opts({ timeoutMs: 250 }));
const elapsed = Date.now() - t0;
assert.deepEqual(rTimeout, { ok: true, scores: [{ score: 0.11, file: 'gen-a.wav' }] }, '超时后应走单次脚本兜底');
assert.deepEqual(readFallback(), ['voice-sim2'], '兜底脚本只跑一次');
assert.ok(elapsed >= 250 && elapsed < 1200, '超时应按 timeoutMs 及时返回，实际 ' + elapsed + 'ms');
ev = readEvents();
const slowRun = ev.filter((e) => e.ev === 'run').at(-1);
await sleep(150);
assert.equal(isAlive(slowRun.pid), false, '超时 worker 应被回收');
const rAfterTimeout = await speakerSimilarity('ref-after.wav', ['gen-a.wav'], opts());
assert.equal(rAfterTimeout.ok, true);
ev = readEvents();
const afterTimeoutRun = ev.filter((e) => e.ev === 'run').at(-1);
assert.notEqual(afterTimeoutRun.pid, slowRun.pid, '超时后下次调用应重建 worker');

// 5. worker 崩溃 + 单次脚本兜底 + 重建
clearFallback();
const rCrash = await speakerSimilarity('ref-crash.wav', ['gen-a.wav'], opts());
assert.deepEqual(rCrash, { ok: true, scores: [{ gen: 'gen-a.wav', score: 0.22 }] });
assert.deepEqual(readFallback(), ['voice-sim']);
ev = readEvents();
const crashRun = ev.filter((e) => e.ev === 'run').at(-1);
assert.equal(crashRun.kind, 'cam');
const rAfterCrash = await mosScore('audio-c.wav', opts());
assert.equal(rAfterCrash.ok, true);
ev = readEvents();
const afterCrashRun = ev.filter((e) => e.ev === 'run').at(-1);
assert.notEqual(afterCrashRun.pid, crashRun.pid, 'worker 崩溃后下次调用应重建');

// 6. worker 回报失败同样走单次脚本兜底
clearFallback();
const rErr = await mosScore('audio-error.wav', opts());
assert.deepEqual(rErr, { ok: true, ovrl: 2, sig: 2.1, bak: 2.2, p808: 2.3 });
assert.deepEqual(readFallback(), ['mos-score']);

// 7. 兜底脚本也失败时返回 voice-quality 同款 ok:false 形状
clearFallback();
const rFail = await speakerSimilarityEres('ref-crash.wav', ['gen-a.wav'], opts());
assert.equal(rFail.ok, false);
assert.ok(String(rFail.reason).startsWith('没有输出：'), '兜底脚本失败时返回 voice-quality 同款形状');
assert.deepEqual(readFallback(), ['voice-sim2']);

// 8. 参数 / 脚本缺失校验与 voice-quality 一致
assert.deepEqual(await speakerSimilarityEres('', [], opts()), { ok: false, reason: '缺少对比音频' });
assert.deepEqual(await speakerSimilarityEres('a.wav', ['b.wav'], { ...opts(), root: path.join(tmp, 'nowhere') }), { ok: false, reason: '找不到 scripts/voice-sim2.py' });
assert.deepEqual(await speakerSimilarity('', [], opts()), { ok: false, reason: '缺少对比音频' });
assert.deepEqual(await mosScore('a.wav', { ...opts(), root: path.join(tmp, 'nowhere') }), { ok: false, reason: '找不到 scripts/mos-score.py' });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('PASS test-v5-worker: 复用/懒加载/串行/空闲退出/超时回收重建/崩溃与失败单次兜底 全部通过');

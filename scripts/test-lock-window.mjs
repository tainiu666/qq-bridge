/**
 * 端到端回归：单实例锁在「启动窗口」内不得被抢走。
 *
 * 背景（F1）：acquireLock() 在 main 最早期执行，server.listen() 在上万行之后。
 * 旧逻辑把「PID 存活 + 控制台端口还没占」判成过期锁并删掉 —— 第二个实例能抢走
 * 活实例的锁，双实例抢同一条 OneBot 事件流、重复回群、互相覆盖 sessions.json。
 *
 * 做法：把最小仓库复制到临时目录（ROOT 跟着走，STATE_DIR = <tmp>/state），
 * 起实例 A（只到持有锁、尚未 listen），再起实例 B，断言：
 *   ① B 以 exit 2 退出（拒绝抢锁）；
 *   ② A 的锁没被删、pid 仍是 A；
 *   ③ B 的 stderr 指出「正在启动」而不是「PID 不存在」。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-lock-'));
const fails = [];
const ok = (m) => console.log('  ok   ' + m);
const bad = (m) => { fails.push(m); console.log('  FAIL ' + m); };

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

copyDir(path.join(REPO, 'src'), path.join(TMP, 'src'));
// bridge.js 有几个跨目录 import（../scripts/...），不带上这段就 ERR_MODULE_NOT_FOUND。
copyDir(path.join(REPO, 'scripts'), path.join(TMP, 'scripts'));
fs.copyFileSync(path.join(REPO, 'package.json'), path.join(TMP, 'package.json'));
fs.copyFileSync(path.join(REPO, 'guard.mjs'), path.join(TMP, 'guard.mjs'));
// 依赖走 junction，不复制：scripts/ 里的构建脚本要 js-yaml，bridge.js 也依赖若干包。
const NM = path.join(REPO, 'node_modules');
if (fs.existsSync(NM)) {
  try { fs.symlinkSync(NM, path.join(TMP, 'node_modules'), 'junction'); }
  catch { copyDir(NM, path.join(TMP, 'node_modules')); }
}
fs.mkdirSync(path.join(TMP, 'public'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
  consolePort: 0,
  allowAllWhenEmpty: true,
  dsh: { baseUrl: 'http://127.0.0.1:1', autoDiscoverPort: false },
  snowluma: { wsUrl: 'ws://127.0.0.1:1' },
}, null, 2));

const LOCK = path.join(TMP, 'state', 'bridge.lock');
const readLock = () => { try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; } };

const child = (extraEnv) => spawn(process.execPath, [path.join(TMP, 'src', 'bridge.js')], {
  cwd: TMP,
  env: { ...process.env, ...extraEnv },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const collect = (p) => {
  const buf = { out: '', err: '' };
  p.stdout.on('data', (d) => { buf.out += d; });
  p.stderr.on('data', (d) => { buf.err += d; });
  return buf;
};
const exited = (p) => new Promise((res) => p.on('exit', (code) => res(code)));

const a = child({});
const aBuf = collect(a);
let aExited = null;
a.on('exit', (code) => { aExited = code; });

// 等 A 真正拿到锁（最多 8 秒），且确认它还没 listen（consolePort: 0 => 端口探测为未知）
let got = null;
for (let i = 0; i < 80; i += 1) {
  await new Promise((r) => setTimeout(r, 100));
  got = readLock();
  if (got && got.pid === a.pid) break;
  if (aExited !== null) break;
}
if (!got || got.pid !== a.pid) {
  bad('实例 A 没能拿到锁（pid=' + a.pid + '，lock=' + JSON.stringify(got) + '，A 退出码=' + aExited + '）');
} else {
  ok('实例 A 持有锁，锁内 pid=' + got.pid + '，含 exe=' + got.exe);
}

// B 必须在启动窗口内拒绝抢锁
const b = child({});
const bBuf = collect(b);
const bCode = await Promise.race([exited(b), new Promise((r) => setTimeout(() => r('timeout'), 20000))]);
if (bCode === 2) ok('实例 B 以 exit 2 退出（拒绝双实例）');
else { bad('实例 B 没有以 exit 2 退出，实际=' + bCode + '（旧 bug 会抢到锁并继续跑）'); try { b.kill('SIGKILL'); } catch {} }

const after = readLock();
if (after && after.pid === a.pid) ok('A 的锁未被删除，pid 仍是 ' + after.pid);
else bad('A 的锁被动了：' + JSON.stringify(after));

// 拒绝理由允许三种合法分支（consolePort: 0 时探测为「未知」，走保守退出那条）：
//   ① 端口尚未监听 ⇒ 另一个实例正在启动   ② 无法探测端口 ⇒ 保守退出   ③ 端口已被占用
const branch = /端口尚未监听/.test(bBuf.err) ? '启动中退避'
  : /无法探测控制台端口/.test(bBuf.err) ? '端口探测未知→保守退出'
  : /端口已被占用/.test(bBuf.err) ? '端口已占用'
  : '';
if (branch) ok('B 的拒绝理由：' + branch);
else bad('B 的 stderr 没说明拒绝原因，实际: ' + bBuf.err.trim().slice(0, 200));
if (/已不存在，按过期锁处理/.test(bBuf.err)) bad('B 误判 A 的锁为过期（PID 明明存活）');

try { a.kill('SIGKILL'); } catch {}
await new Promise((r) => setTimeout(r, 300));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}

console.log(fails.length ? '\nFAILED (' + fails.length + ')' : '\nPASS: 启动窗口内不会再被抢锁');
process.exit(fails.length ? 1 : 0);

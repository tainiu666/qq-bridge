#!/usr/bin/env node
// run-upgrade-tests.mjs — 逐个隔离跑 scripts/ 下的 test-upgrade-*.mjs 与 test-four-*.mjs / test-five-*.mjs
//
// 用法:
//   node scripts/run-upgrade-tests.mjs                 # 全跑（默认单测上限 600 秒）
//   node scripts/run-upgrade-tests.mjs --timeout 120   # 单测上限秒数
//   node scripts/run-upgrade-tests.mjs --list          # 只列清单
//   node scripts/run-upgrade-tests.mjs --allow-nested  # 允许在 runner 内再嵌套调用
// 退出码：0 全过 / 1 有失败或超时
// 每个测试都是独立子进程，子进程强制 QQ_BRIDGE_TEST_LIVE=0（离线）；一个失败也继续跑完再汇总。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SELF = path.basename(fileURLToPath(import.meta.url));
const PATTERNS = [/^test-upgrade-.*\.mjs$/, /^test-four-.*\.mjs$/, /^test-five-.*\.mjs$/];

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? def : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true);
}

if (process.env.QQB_UPGRADE_RUNNER === '1' && !process.argv.includes('--allow-nested')) {
  console.error('检测到已经在升级测试 runner 里了（QQB_UPGRADE_RUNNER=1），拒绝递归重跑。');
  process.exit(0);
}

const rawTimeout = Number(arg('timeout', 600));
const TIMEOUT = Math.max(1, (Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 600) * 1000);
const LIST = Boolean(arg('list', false));

const files = fs.readdirSync(HERE)
  .filter(f => f !== SELF && PATTERNS.some(re => re.test(f)))
  .sort();

if (!files.length) { console.error('没有匹配的 test-upgrade-*.mjs / test-four-*.mjs / test-five-*.mjs'); process.exit(1); }
if (LIST) {
  for (const f of files) console.log(f);
  console.log('共 ' + files.length + ' 个');
  process.exit(0);
}

console.error('逐个隔离离线运行：共 ' + files.length + ' 个（单测上限 ' + (TIMEOUT / 1000) + 's，QQ_BRIDGE_TEST_LIVE=0）');
const rows = [];
const t0 = Date.now();
for (const [i, file] of files.entries()) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join('scripts', file)], {
    cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT, windowsHide: true,
    env: { ...process.env, QQB_UPGRADE_RUNNER: '1', QQ_BRIDGE_TEST_LIVE: '0' },
  });
  const ms = Date.now() - started;
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const ok = !timedOut && !r.error && r.status === 0;
  const tail = (String(r.stderr || '') + String(r.stdout || '')).trim().split(/\r?\n/).filter(Boolean);
  if (tail.length > 30) tail.splice(20, tail.length - 30, '…');
  rows.push({ file, ok, timedOut, code: r.status, ms, tail });
  const tag = ok ? 'PASS' : (timedOut ? 'TIME' : 'FAIL');
  console.error('[' + String(i + 1).padStart(String(files.length).length) + '/' + files.length + '] ' + tag + '  ' + file + '  ' + (ms / 1000).toFixed(1) + 's');
  if (!ok) {
    if (r.error && !timedOut) console.error('        ' + r.error.message);
    for (const line of tail) console.error('        ' + line);
  }
}

const pass = rows.filter(r => r.ok).length;
const fail = rows.filter(r => !r.ok && !r.timedOut);
const time = rows.filter(r => r.timedOut);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log('\n===== 汇总：' + pass + '/' + rows.length + ' 通过   失败 ' + fail.length + '   超时 ' + time.length + '   用时 ' + secs + 's =====');
for (const r of rows) {
  if (!r.ok) console.log('  ' + (r.timedOut ? 'TIME' : 'FAIL') + ' ' + r.file + ' (exit=' + r.code + ')');
}
if (fail.length || time.length) process.exitCode = 1;

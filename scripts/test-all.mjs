#!/usr/bin/env node
// test-all.mjs — 一次跑完 scripts/ 下所有 test-*.mjs（package.json 的 test 只挂了 8 个）
//
// 用法:
//   node scripts/test-all.mjs                 # 全跑，串行
//   node scripts/test-all.mjs --list          # 只列清单
//   node scripts/test-all.mjs --only voice    # 只跑名字含 voice 的
//   node scripts/test-all.mjs --skip mcp      # 排除名字含 mcp 的
//   node scripts/test-all.mjs --timeout 120   # 单个上限秒数（默认 240：test-audit 单独要跑 6~7 分钟）
//   node scripts/test-all.mjs --fail-fast     # 第一个失败就停
//   node scripts/test-all.mjs --json out.json # 额外存一份结果
// 退出码：0 全过 / 1 有失败或超时
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? def : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true);
}

const TIMEOUT = Number(arg('timeout', 240)) * 1000;
const ONLY = arg('only', null);
const SKIP = arg('skip', null);
const FAIL_FAST = Boolean(arg('fail-fast', false));
const LIST = Boolean(arg('list', false));
const JSON_OUT = arg('json', null);

if (process.env.QQB_TEST_ALL === '1' && !process.argv.includes('--allow-nested')) {
  console.error('检测到已经在 test-all 里了（QQB_TEST_ALL=1），拒绝再套一层：这会把每个测试都递归重跑一遍。');
  process.exit(0);
}

let files = fs.readdirSync(path.join(ROOT, 'scripts'))
  .filter(f => /^test-.*\.mjs$/.test(f) && f !== 'test-all.mjs')
  .sort();
if (ONLY) files = files.filter(f => f.includes(String(ONLY)));
if (SKIP) files = files.filter(f => !f.includes(String(SKIP)));

if (!files.length) { console.error('没有匹配的 test-*.mjs'); process.exit(1); }
if (LIST) { for (const f of files) console.log(f); console.log('共 ' + files.length + ' 个'); process.exit(0); }

const rows = [];
const t0 = Date.now();
for (const [i, file] of files.entries()) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join('scripts', file)], {
    cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT,
    env: { ...process.env, QQB_TEST_ALL: '1' },
  });
  const ms = Date.now() - started;
  const timedOut = r.error && r.error.code === 'ETIMEDOUT';
  const ok = !timedOut && r.status === 0;
  const tail = (String(r.stderr || '') + String(r.stdout || '')).trim().split(/\r?\n/).filter(Boolean).slice(-6);
  rows.push({ file, ok, timedOut, code: r.status, ms, tail });
  const tag = ok ? 'PASS' : (timedOut ? 'TIME' : 'FAIL');
  console.error('[' + String(i + 1).padStart(String(files.length).length) + '/' + files.length + '] ' + tag + '  ' + file + '  ' + (ms / 1000).toFixed(1) + 's');
  if (!ok) for (const line of tail) console.error('        ' + line);
  if (!ok && FAIL_FAST) {
    console.error('--fail-fast：停在这里');
    process.exitCode = 1;
    break;
  }
}

const pass = rows.filter(r => r.ok).length;
const fail = rows.filter(r => !r.ok && !r.timedOut);
const time = rows.filter(r => r.timedOut);
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log('\n===== 汇总：' + pass + '/' + rows.length + ' 通过   失败 ' + fail.length + '   超时 ' + time.length + '   用时 ' + secs + 's =====');
if (fail.length) { console.log('失败：'); for (const r of fail) console.log('  - ' + r.file + '（exit ' + r.code + '）'); }
if (time.length) { console.log('超时（' + TIMEOUT / 1000 + 's）：'); for (const r of time) console.log('  - ' + r.file); }

if (JSON_OUT) {
  fs.writeFileSync(path.resolve(ROOT, String(JSON_OUT)), JSON.stringify({ at: new Date().toISOString(), total: rows.length, pass, fail: fail.map(r => r.file), timeout: time.map(r => r.file), rows }, null, 2));
  console.log('结果已写入 ' + JSON_OUT);
}

process.exitCode = (fail.length || time.length) ? 1 : 0;

// SnowLuma 冻结自保的本地验收（无网络）：node scripts/verify-snowluma-frozen.mjs
// 覆盖 6 组：① package.json 精确锁 ② package-lock 对齐 ③ pnpm-lock 对齐
//            ④ 离线恢复包完整性(逐文件 sha256) ⑤ 离线可导入(补丁后 dist 纯 ESM) ⑥ 现装 node_modules 补丁状态
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZONE = path.join(ROOT, 'state', 'frozen-snowluma');
const PKGS = ['@snowluma/sdk', '@snowluma/mcp'];
const FROZEN_VERSION = '1.14.22';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const bundleDir = (name, ver) => path.join(ZONE, name.replace('/', '__') + '@' + ver);

let failures = 0;
const ok = (m) => console.log('  PASS ' + m);
const bad = (m) => { console.log('  FAIL ' + m); failures++; };
const section = (t) => console.log('\n[' + t + ']');

// 1. package.json 精确锁
section('1. package.json 精确锁');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
for (const n of PKGS) {
  const v = pkg.dependencies ? pkg.dependencies[n] : undefined;
  if (v === FROZEN_VERSION) ok(n + ' = ' + FROZEN_VERSION);
  else bad(n + ' = ' + v + '（应为精确 ' + FROZEN_VERSION + '）');
}

// 2. package-lock 对齐
section('2. package-lock 对齐');
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const rootDeps = (lock.packages && lock.packages[''] && lock.packages[''].dependencies) || {};
for (const n of PKGS) {
  if (rootDeps[n] === FROZEN_VERSION) ok('root deps ' + n + '=' + FROZEN_VERSION);
  else bad('root deps ' + n + '=' + rootDeps[n]);
  const node = lock.packages && lock.packages['node_modules/' + n];
  if (node && node.version === FROZEN_VERSION) ok('locked ' + n + '=' + FROZEN_VERSION);
  else bad('locked ' + n + '=' + (node && node.version));
  if (String((node && node.resolved) || '').includes(FROZEN_VERSION)) ok(n + ' tarball ' + FROZEN_VERSION);
  else bad(n + ' tarball ' + (node && node.resolved));
}

// 3. pnpm-lock 对齐
section('3. pnpm-lock 对齐');
const yl = fs.readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8');
for (const n of PKGS) {
  if (yl.includes("'" + n + '@' + FROZEN_VERSION + "'")) ok('pnpm ' + n + '@' + FROZEN_VERSION);
  else bad('pnpm 缺 ' + n + '@' + FROZEN_VERSION);
}
const specCount = (yl.match(/specifier: 1\.14\.22/g) || []).length;
if (specCount >= 2) ok('pnpm specifier 1.14.22 x' + specCount);
else bad('pnpm specifier 1.14.22 只有 ' + specCount);

// 4. 离线恢复包完整性
section('4. 离线恢复包完整性');
let manifest = null;
try { manifest = JSON.parse(fs.readFileSync(path.join(ZONE, 'manifest.json'), 'utf8')); ok('manifest 存在'); }
catch (e) { bad('manifest 缺失，先跑 node scripts/freeze-snowluma.mjs'); }
if (manifest) {
  for (const n of PKGS) {
    const info = manifest.packages && manifest.packages[n];
    if (!info) { bad('manifest 缺 ' + n); continue; }
    if (info.version !== FROZEN_VERSION) bad(n + ' 恢复包版本 ' + info.version + '（应 ' + FROZEN_VERSION + '）');
    const dir = bundleDir(n, info.version);
    let mism = 0, cnt = 0;
    for (const [rel, h] of Object.entries(info.files || {})) {
      cnt++;
      const p = path.join(dir, rel);
      if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== h) mism++;
    }
    if (mism === 0) ok(n + ' 恢复包校验通过（' + cnt + ' 文件）');
    else bad(n + ' 恢复包 ' + mism + '/' + cnt + ' 文件 sha256 不符');
  }
}

// 5. 离线可导入（补丁后 dist 纯 ESM 解析）
section('5. 离线可导入证明');
try {
  const info = manifest && manifest.packages && manifest.packages['@snowluma/sdk'];
  const ver = info ? info.version : FROZEN_VERSION;
  const dir = bundleDir('@snowluma/sdk', ver);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-offline-'));
  const dst = path.join(tmp, 'sdk');
  fs.cpSync(dir, dst, { recursive: true });
  const entry = path.join(dst, 'dist', 'index.js');
  if (!fs.existsSync(entry)) throw new Error('dist/index.js 不存在');
  const mod = await import(pathToFileURL(entry).href + '?v=' + Date.now());
  if (typeof mod.SnowLumaWebSocketClient === 'function') ok('import 成功，SnowLumaWebSocketClient 可用');
  else bad('import 成功但缺 SnowLumaWebSocketClient 导出');
  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) { bad('离线 import 失败：' + e.message); }

// 6. 现装 node_modules 补丁状态
section('6. 现装 node_modules 补丁状态');
try {
  const wc = fs.readFileSync(path.join(ROOT, 'node_modules', '@snowluma', 'sdk', 'dist', 'client', 'websocket-client.js'), 'utf8');
  if (wc.includes('qq-bridge patch')) ok('socket 代际守卫补丁存在');
  else bad('socket 守卫补丁缺失（postinstall 未跑？）');
} catch (e) { bad('读不到 websocket-client.js：' + e.message); }

console.log('');
if (failures === 0) { console.log('ALL PASS'); process.exit(0); }
else { console.log(failures + ' 项未通过'); process.exit(1); }

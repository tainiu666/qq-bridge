// 冻结 SnowLuma SDK / MCP 的离线恢复包（「冻结自保」第 1 层）。
//
// 背景：SnowLuma 上游 GitHub 仓库已被作者删除，npm 仍供 1.14.22 但不能保证永远。
// 本脚本把**当前已安装、已打过 postinstall 补丁**的 @snowluma/sdk 与 @snowluma/mcp
// 整棵目录复制到 state/frozen-snowluma/ —— state/ 已在 .gitignore，属「个人离线重装缓存」，
// 不入库、不再分发，符合 NOTICE.md 2.2 与设计不变量 L6（不打包/不部署 SnowLuma 组件）。
//
// 用法：
//   node scripts/freeze-snowluma.mjs            构建/刷新恢复包（默认）
//   node scripts/freeze-snowluma.mjs --restore  从恢复包离线重建 node_modules（先校验 sha256）
//   node scripts/freeze-snowluma.mjs --check     只校验恢复包完整性
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZONE = path.join(ROOT, 'state', 'frozen-snowluma');
const PKGS = ['@snowluma/sdk', '@snowluma/mcp'];
const FROZEN_VERSION = '1.14.22';
const mode = process.argv.includes('--restore') ? 'restore'
  : process.argv.includes('--check') ? 'check' : 'build';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pkgDir = (name) => path.join(ROOT, 'node_modules', ...name.split('/'));
const bundleDir = (name, ver) => path.join(ZONE, name.replace('/', '__') + '@' + ver);

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full));
  }
  return out;
}
function hashTree(dir) {
  const files = {};
  for (const rel of walk(dir)) files[rel] = sha256(fs.readFileSync(path.join(dir, rel)));
  return files;
}
function readVersion(name) {
  return JSON.parse(fs.readFileSync(path.join(pkgDir(name), 'package.json'), 'utf8')).version;
}

function build() {
  fs.mkdirSync(ZONE, { recursive: true });
  const manifest = { createdAt: new Date().toISOString(), node: process.version, frozenVersion: FROZEN_VERSION, packages: {}, locks: {} };
  for (const name of PKGS) {
    const src = pkgDir(name);
    if (!fs.existsSync(src)) throw new Error('未安装：' + name);
    const version = readVersion(name);
    const real = fs.realpathSync(src);
    const dest = bundleDir(name, version);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(real, dest, { recursive: true, force: true });
    const files = hashTree(dest);
    manifest.packages[name] = { version, fileCount: Object.keys(files).length, files };
    console.log('[freeze] ' + name + '@' + version + ' -> ' + path.relative(ROOT, dest) + ' (' + Object.keys(files).length + ' files)');
  }
  for (const lock of ['package.json', 'package-lock.json', 'pnpm-lock.yaml']) {
    const p = path.join(ROOT, lock);
    if (fs.existsSync(p)) manifest.locks[lock] = sha256(fs.readFileSync(p));
  }
  fs.writeFileSync(path.join(ZONE, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(ZONE, 'RESTORE.md'), restoreDoc());
  console.log('[freeze] manifest + RESTORE.md 写出：' + path.relative(ROOT, ZONE));
}

function check() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ZONE, 'manifest.json'), 'utf8'));
  let bad = 0;
  for (const name of PKGS) {
    const info = manifest.packages && manifest.packages[name];
    if (!info) { console.error('[check] manifest 缺 ' + name); bad++; continue; }
    const dir = bundleDir(name, info.version);
    let mism = 0, cnt = 0;
    for (const [rel, h] of Object.entries(info.files || {})) {
      cnt++;
      const p = path.join(dir, rel);
      if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== h) mism++;
    }
    if (mism === 0) console.log('[check] ' + name + '@' + info.version + ' OK (' + cnt + ' files)');
    else { console.error('[check] ' + name + ' ' + mism + '/' + cnt + ' 文件 sha256 不符'); bad++; }
  }
  if (bad) { console.error('[check] 恢复包校验失败'); process.exit(1); }
  console.log('[check] 恢复包校验通过');
}

function restore() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ZONE, 'manifest.json'), 'utf8'));
  for (const name of PKGS) {
    const info = manifest.packages && manifest.packages[name];
    if (!info) throw new Error('恢复包缺少 ' + name);
    const dir = bundleDir(name, info.version);
    for (const [rel, h] of Object.entries(info.files || {})) {
      const p = path.join(dir, rel);
      if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== h) throw new Error(name + ' 恢复包校验失败：' + rel);
    }
    const target = pkgDir(name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(dir, target, { recursive: true, force: true });
    console.log('[restore] ' + name + '@' + info.version + ' -> node_modules/' + name);
  }
  console.log('[restore] 完成。可运行 node scripts/verify-snowluma-frozen.mjs 复验。');
}

function restoreDoc() {
  return [
    '# SnowLuma 冻结恢复包（个人离线缓存，不入库、不发布）',
    '',
    '本目录由 node scripts/freeze-snowluma.mjs 生成，保存当前可用（已打 postinstall 补丁）的',
    '@snowluma/sdk 与 @snowluma/mcp@' + FROZEN_VERSION + ' 完整目录树 + 逐文件 sha256。',
    '用途：当 npm 源无法安装、或 node_modules 丢失时，无需联网即可重建。',
    '',
    '## 何时用',
    '- npm ci / pnpm install 拉不到 @snowluma/* 时；',
    '- 误删 node_modules 或需要在一台断网机器上复活时。',
    '',
    '## 恢复步骤（离线，无需网络）',
    '1. 确认基础依赖（@modelcontextprotocol/sdk、zod、js-yaml 等 MIT 包仍在 node_modules；',
    '   若整棵树都没了，先 pnpm install --offline 从 pnpm store 还原，本恢复包只负责 snowluma 两个包）；',
    '2. 运行 node scripts/freeze-snowluma.mjs --restore（会先校验 sha256 再写回 node_modules）；',
    '3. 运行 node scripts/verify-snowluma-frozen.mjs 复验；',
    '4. 重启桥接。',
    '',
    '## 注意',
    '- 恢复包只冻结 snowluma 两个包，不重分发其源码/二进制（NOTICE 2.2、L6）；',
    '- 若 package.json/lockfile 版本变了，需重跑本脚本刷新恢复包。',
    ''
  ].join('\n');
}

if (mode === 'restore') restore();
else if (mode === 'check') check();
else build();

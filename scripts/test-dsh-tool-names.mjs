import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectDshToolNames, compareDshToolNames, DESKTOP_TOOL_SOURCES } from './dsh-tool-names.mjs';

const version = '0.3.0-rc.2';
const brand = JSON.stringify({ name: '@deepseek-ai/dsh-brand', version });
const source = 'throw Error("只读源码"); tools.register(defineTool({ name: "read" }));';
const patch = '  - toolName: subagent_fork';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-dsh-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeArchive() {
  const chunks = [];
  let offset = 0;
  function entry(text) {
    const data = Buffer.from(text);
    const hash = createHash('sha256').update(data).digest('hex');
    const item = { offset: String(offset), size: data.length, integrity: { algorithm: 'SHA256', hash } };
    chunks.push(data);
    offset += data.length;
    return item;
  }
  const packages = {
    'dsh-brand': { files: { 'package.json': entry(brand) } },
    'dsh-tool-fs': { files: { 'index.js': entry(source), 'tools.patch.yml': entry(patch) } },
  };
  const modules = { files: { '@deepseek-ai': { files: packages } } };
  const index = Buffer.from(JSON.stringify({ files: { dsh: { files: { node_modules: modules } } } }));
  const header = Buffer.alloc(16 + Math.ceil(index.length / 4) * 4);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(header.length - 8, 4);
  header.writeUInt32LE(header.length - 12, 8);
  header.writeUInt32LE(index.length, 12);
  index.copy(header, 16);
  return Buffer.concat([header, ...chunks]);
}

function scan(packagesDir) {
  return collectDshToolNames({ packagesDir, pluginDirs: [] });
}

test('桌面包和解包目录提供相同的工具名、版本与出处', t => {
  const root = fixture(t);
  const archive = path.join(root, 'app.asar');
  fs.writeFileSync(archive, makeArchive());
  fs.mkdirSync(path.join(root, 'dsh-brand'));
  fs.writeFileSync(path.join(root, 'dsh-brand/package.json'), brand);
  fs.mkdirSync(path.join(root, 'dsh-tool-fs'));
  fs.writeFileSync(path.join(root, 'dsh-tool-fs/index.js'), source);
  fs.writeFileSync(path.join(root, 'dsh-tool-fs/tools.patch.yml'), patch);
  const packed = scan(archive);
  const unpacked = scan(root);
  assert.equal(packed.version, version);
  assert.equal(unpacked.version, version);
  assert.deepEqual(packed.names, unpacked.names);
  assert.deepEqual([...packed.names.keys()].sort(), ['read', 'subagent_fork']);
  assert.deepEqual(packed.names.get('read'), new Set(['dsh-tool-fs']));
});

test('安装包截断或登记内容损坏时中止对账', t => {
  const archive = path.join(fixture(t), 'app.asar');
  const data = makeArchive();
  fs.writeFileSync(archive, data.subarray(0, -1));
  assert.throws(() => scan(archive), /数据范围异常/);
  data[data.length - 1] ^= 1;
  fs.writeFileSync(archive, data);
  assert.throws(() => scan(archive), /摘要校验失败/);
});

test('已核实的历史名称仅对相应版本生效，拼错名称、来源错误及漏登记仍须核实', () => {
  const names = new Map();
  for (const [pkg, tools] of Object.entries(DESKTOP_TOOL_SOURCES)) {
    for (const name of tools) names.set(name, new Set([pkg]));
  }
  const guard = { RESTRICTED_TOOL_NAMES: [...names.keys(), 'win_bash', 'schedule_veiw'] };
  names.set('schedule_view', new Set(['other-package']));
  names.set('session_new_action', new Set(['dsh-tool-session-control']));
  const diff = compareDshToolNames({ version, names }, guard);
  assert.deepEqual(diff.compatibility, ['win_bash']);
  assert.deepEqual(diff.unverified, ['schedule_veiw']);
  assert.deepEqual(diff.wrongSources, ['schedule_view ← dsh-tool-schedule']);
  assert.deepEqual(diff.missing, ['session_new_action']);
  const unknown = compareDshToolNames({ names, version: '0.3.0-rc.3' }, guard);
  assert.deepEqual(unknown.compatibility, []);
  assert.deepEqual(unknown.unverified, ['win_bash', 'schedule_veiw']);
});

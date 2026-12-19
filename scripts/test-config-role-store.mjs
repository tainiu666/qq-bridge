// 离线回归：config-store（原子读写/JSON 容错）与 role-store（人格/预设 helper）直接单测。
// 只用临时目录与注入桩，不读取正式 config.json / state，不启动服务或子进程。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { atomicWriteJson, atomicWriteText, atomicWriteTextSynced, readJsonSafe, renameWithRetry } from '../src/config-store.js';
import {
  createRoleStore, applyRoleInjectLimit, firstMeaningfulLine, knownPresetName, sanitizeRoleName,
  validateRoleContent, validateRoleName, PRESET_NAMES, PRESET_POLICY_REV,
  ROLE_CONTENT_MAX_BYTES, ROLE_INJECT_MAX_CHARS_DEFAULT, ROLE_NAME_MAX,
} from '../src/role-store.js';

const makeTemp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qq-store-test-'));
const tmpNames = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

test('config-store: readJsonSafe BOM/容错/required', () => {
  const dir = makeTemp();
  try {
    const file = path.join(dir, 'a.json');
    assert.deepEqual(readJsonSafe(file, { fallback: true }), { fallback: true });
    assert.deepEqual(readJsonSafe(file, null), null);
    fs.writeFileSync(file, '\uFEFF{"a":1}', 'utf8');
    assert.deepEqual(readJsonSafe(file, null), { a: 1 });
    fs.writeFileSync(file, '{bad', 'utf8');
    assert.deepEqual(readJsonSafe(file, { fallback: 2 }), { fallback: 2 });
    assert.throws(() => readJsonSafe(file, null, true), /配置文件读取\/解析失败/);
    assert.throws(() => readJsonSafe(path.join(dir, 'missing.json'), null, true), /配置文件读取\/解析失败/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config-store: 原子写 JSON/文本与 rename', () => {
  const dir = makeTemp();
  try {
    const jsonFile = path.join(dir, 'nested', 'cfg.json');
    const obj = { b: 2, a: [1, 2] };
    atomicWriteJson(jsonFile, obj);
    assert.equal(fs.readFileSync(jsonFile, 'utf8'), JSON.stringify(obj, null, 2) + '\n');
    assert.deepEqual(tmpNames(path.dirname(jsonFile)), []);
    atomicWriteJson(jsonFile, { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonFile, 'utf8')), { ok: true });
    assert.deepEqual(tmpNames(path.dirname(jsonFile)), []);

    const textFile = path.join(dir, 'texts', 'a.txt');
    atomicWriteTextSynced(textFile, 'hello');
    assert.equal(fs.readFileSync(textFile, 'utf8'), 'hello');
    atomicWriteText(textFile, 'world');
    assert.equal(fs.readFileSync(textFile, 'utf8'), 'world');
    assert.deepEqual(tmpNames(path.dirname(textFile)), []);

    const from = path.join(dir, 'from.txt');
    const to = path.join(dir, 'to.txt');
    fs.writeFileSync(from, 'moved', 'utf8');
    renameWithRetry(from, to);
    assert.equal(fs.readFileSync(to, 'utf8'), 'moved');
    assert.equal(fs.existsSync(from), false);
    assert.throws(() => renameWithRetry(path.join(dir, 'missing'), to, 2), /ENOENT/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('role-store: 纯函数校验、上限与预设名校验', () => {
  assert.equal(sanitizeRoleName(' 测试!人格-A_1 '), '测试人格-A_1');
  assert.equal(validateRoleName('测试人格-A_1'), '测试人格-A_1');
  assert.throws(() => validateRoleName('   '), /人格名不能为空/);
  assert.throws(() => validateRoleName('README'), /是保留名称/);
  assert.throws(() => validateRoleName('CON'), /系统保留名称/);
  assert.throws(() => validateRoleName('com1'), /系统保留名称/);
  assert.throws(() => validateRoleName('a'.repeat(ROLE_NAME_MAX + 1)), /人格名过长/);
  assert.equal(ROLE_NAME_MAX, 40);
  assert.equal(validateRoleContent('  a\r\nb  '), 'a\nb');
  assert.throws(() => validateRoleContent('  '), /人格内容不能为空/);
  assert.throws(() => validateRoleContent('x'.repeat(ROLE_CONTENT_MAX_BYTES + 1)), /人格内容过长/);
  assert.equal(firstMeaningfulLine('\n# 标题\n- 列表项'), '标题');
  assert.equal(firstMeaningfulLine(''), '');
  assert.equal(applyRoleInjectLimit(undefined), ROLE_INJECT_MAX_CHARS_DEFAULT);
  assert.equal(applyRoleInjectLimit(10), 1000);
  assert.equal(applyRoleInjectLimit(99999), 20000);
  assert.equal(applyRoleInjectLimit(4321.6), 4322);
  assert.equal(knownPresetName(undefined), PRESET_NAMES.v2);
  assert.equal(knownPresetName(''), PRESET_NAMES.v2);
  assert.equal(knownPresetName('qq-chat-v2'), 'qq-chat-v2');
  assert.equal(knownPresetName('qq-chat-v2-owner'), 'qq-chat-v2-owner');
  assert.equal(knownPresetName('qq-chat'), null);
  assert.equal(knownPresetName('../x'), null);
  assert.equal(PRESET_POLICY_REV, 'split-owner-20261109');
});

test('role-store: 人格读写、列表、摘要与告警随注入上限动态变化', () => {
  const dir = makeTemp();
  let maxChars = 500;
  try {
    const root = path.join(dir, 'repo');
    const rolesDir = path.join(root, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    const store = createRoleStore({
      root,
      stateDir: path.join(root, 'state'),
      resolveInstalledPreset: () => { throw new Error('unused'); },
      synchronizePreset: () => { throw new Error('unused'); },
      renderPatch: () => '',
      extractPresetPrefix: () => null,
      getMaxInjectChars: () => maxChars,
    });
    assert.equal(store.ROLES_DIR, rolesDir);
    fs.writeFileSync(path.join(rolesDir, 'README.md'), '# docs', 'utf8');
    fs.writeFileSync(path.join(rolesDir, 'Zeta.md'), '# Zeta', 'utf8');
    store.writeRoleContent('测试人格', '第一行\n第二行');
    assert.equal(store.readRoleContent('测试人格'), '第一行\n第二行\n');
    store.writeRoleContent('已有换行', 'a\n');
    assert.equal(fs.readFileSync(store.roleFilePath('已有换行'), 'utf8'), 'a\n');
    assert.deepEqual([...store.listRoles()].sort(), ['Zeta', '已有换行', '测试人格'].sort());

    const card = [
      '# 测试卡',
      '这里是一段比较长的公共说明文本。',
      '',
      '## 回复示例',
      '- 说明行',
      '- 你好 世界',
      '- 用空格分条 [SILENT]',
    ].join('\n');
    const warnings = store.roleWarnings(card);
    assert.ok(warnings.some((w) => w.includes('一代仿真专用指令')), JSON.stringify(warnings));
    assert.ok(warnings.some((w) => w.includes('回复示例')), JSON.stringify(warnings));
    assert.equal(warnings.some((w) => w.includes('超出注入上限')), false);

    let entry = store.roleSummaries().find((row) => row.name === '测试人格');
    assert.ok(entry);
    assert.equal(entry.excerpt, '第一行');
    assert.equal(entry.chars, '第一行\n第二行\n'.length);
    assert.equal(entry.bytes, Buffer.byteLength('第一行\n第二行\n', 'utf8'));
    assert.equal(entry.lines, 3);
    assert.equal(entry.truncated, false);
    assert.ok(entry.injectedV2 > 0 && entry.injectedV2 <= 500);

    maxChars = 1;
    assert.ok(store.roleWarnings('第一行\n第二行').some((w) => w.includes('超出注入上限')));
    entry = store.roleSummaries().find((row) => row.name === '测试人格');
    assert.equal(entry.injectedV1, 1);
    assert.equal(entry.injectedV2, 1);
    assert.equal(entry.truncated, true);
    assert.equal(entry.warnings, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('role-store: 预设读取/安装同步/备份/状态（路径与依赖注入）', () => {
  const dir = makeTemp();
  const prevHome = process.env.DSH_HOME;
  try {
    const root = path.join(dir, 'repo');
    const stateDir = path.join(root, 'state');
    const home = path.join(dir, 'dsh-home');
    process.env.DSH_HOME = home;
    const presetDir = path.join(root, 'dsh', 'agent-presets', 'qq-chat-v2');
    fs.mkdirSync(presetDir, { recursive: true });
    const sourceYaml = path.join(presetDir, 'agent.cordis.yml');
    fs.writeFileSync(sourceYaml, 'PREFIX: hello\n', 'utf8');
    const writes = [];
    const syncCalls = [];
    const store = createRoleStore({
      root,
      stateDir,
      resolveInstalledPreset: (name, { home: h, knownPresetName: known }) => {
        if (!known(name)) throw new Error('Unknown preset');
        return path.join(h, 'installed', name + '.yml');
      },
      synchronizePreset: (name, target, options) => {
        syncCalls.push({ name, target, options });
        return { synced: true, changed: false };
      },
      renderPatch: (name) => `patch:${name}`,
      extractPresetPrefix: (text) => (text.includes('PREFIX:') ? 'prefix-body' : null),
      writeText: (file, text) => { writes.push({ file, text }); fs.writeFileSync(file, text); },
      getMaxInjectChars: () => 8000,
    });
    assert.equal(store.presetSourceYaml('qq-chat-v2'), sourceYaml);
    const installed = path.join(home, 'installed', 'qq-chat-v2.yml');
    assert.equal(store.installedPresetYaml('qq-chat-v2'), installed);
    assert.deepEqual(store.readPresetPromptText('qq-chat-v2'), { text: 'PREFIX: hello\n', prefix: 'prefix-body' });
    fs.writeFileSync(sourceYaml, 'no prefix here', 'utf8');
    assert.throws(() => store.readPresetPromptText('qq-chat-v2'), /找不到 persona\.prefix/);
    assert.throws(() => store.readPresetPromptText('missing'), /找不到预设文件/);
    fs.writeFileSync(sourceYaml, 'PREFIX: restored', 'utf8');

    store.syncInstalledPreset('qq-chat-v2');
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].name, 'qq-chat-v2');
    assert.equal(syncCalls[0].target, installed);
    assert.equal(syncCalls[0].options.knownPresetName, knownPresetName);
    assert.equal(syncCalls[0].options.sourceFor, store.presetSourceYaml);
    assert.equal(syncCalls[0].options.renderPatch('x'), 'patch:x');
    syncCalls[0].options.writeText(path.join(dir, 'written.txt'), 'ok');
    assert.equal(writes.length, 1);
    const explicitTarget = path.join(dir, 'explicit.patch.yml');
    store.syncInstalledPreset('qq-chat-v2', explicitTarget);
    assert.equal(syncCalls[1].target, explicitTarget);

    assert.equal(store.presetBackupPrefix('qq-chat-v2'), 'qq-chat-v2.agent.cordis.yml');
    const backupDir = path.join(stateDir, 'preset-backups');
    assert.equal(store.PRESET_BACKUP_DIR, backupDir);
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(path.join(backupDir, `qq-chat-v2.agent.cordis.yml.2020-01-01T00-00-0${i}`), 'old' + i);
    }
    const other = path.join(backupDir, 'qq-chat-v2-owner.agent.cordis.yml.2020-01-01T00-00-00');
    fs.writeFileSync(other, 'other');
    const backup = store.backupPresetFile('qq-chat-v2');
    assert.ok(backup.startsWith(backupDir + path.sep));
    assert.equal(fs.readFileSync(backup, 'utf8'), 'PREFIX: restored');
    assert.equal(fs.existsSync(path.join(backupDir, 'qq-chat-v2.agent.cordis.yml.2020-01-01T00-00-00')), false);
    assert.equal(fs.existsSync(path.join(backupDir, 'qq-chat-v2.agent.cordis.yml.2020-01-01T00-00-01')), true);
    assert.equal(fs.existsSync(other), true);
    assert.equal(store.backupPresetFile('missing'), null);
    const backups = store.listPresetBackups('qq-chat-v2');
    assert.equal(backups.length, 10);
    assert.ok(backups.every((b) => b.file.startsWith('qq-chat-v2.agent.cordis.yml.')));
    assert.deepEqual(backups.map((b) => b.file), backups.map((b) => b.file).slice().sort().reverse());
    assert.ok(backups.every((b) => Number.isFinite(b.mtime)));

    const statusBefore = store.presetStatus('qq-chat-v2');
    assert.equal(statusBefore.preset, 'qq-chat-v2');
    assert.equal(statusBefore.sourceFile, path.join('dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'));
    assert.equal(statusBefore.installed, false);
    assert.equal(statusBefore.requiresRestart, true);
    assert.match(statusBefore.label, /仿真/);
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, 'x');
    assert.equal(store.presetStatus('qq-chat-v2').installed, true);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

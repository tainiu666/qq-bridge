import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DESKTOP_TOOL_SOURCES } from './dsh-tool-names.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-tool-restrict-'));
const entry = new URL('../plugins/qq-agent-presets/qq-tool-restrict-lean7.mjs', import.meta.url);

async function load(name) {
  const log = path.join(tmp, name + '.log');
  const oldLog = process.env.QQ_TOOL_RESTRICT_LOG;
  const oldMode = process.env.QQB_TOOL_MODE;
  process.env.QQ_TOOL_RESTRICT_LOG = log;
  process.env.QQB_TOOL_MODE = 'minimal';
  try { return { plugin: await import(entry.href + '?' + name), log }; }
  finally {
    if (oldLog === undefined) delete process.env.QQ_TOOL_RESTRICT_LOG;
    else process.env.QQ_TOOL_RESTRICT_LOG = oldLog;
    if (oldMode === undefined) delete process.env.QQB_TOOL_MODE;
    else process.env.QQB_TOOL_MODE = oldMode;
  }
}

function registry(names = [], { canProbe = true } = {}) {
  const known = new Set(names);
  const hidden = new Set();
  let guard;
  const ctx = { tools: {
    restrict({ deny }) {
      const invalid = deny.some((name) => !known.has(name));
      if (invalid) throw new Error('unknown global tool' + (canProbe ? '; known global tools: ' + ([...known].join(', ') || '(none)') : ''));
      for (const name of deny) hidden.add(name);
    },
    guard(fn) { guard = fn; }
  } };
  return { ctx, known, hidden, get guard() { return guard; } };
}

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('全局清单可读时，守卫隐藏拒绝项，允许的 QQ、出图和本地工具仍留在清单里', async () => {
  const { plugin, log } = await load('known');
  const kept = ['mcp__snowluma__qq_send_message', 'mcp__snowluma-host__snowluma_status',
    'mcp__web-search-safe__web_search', 'edit_image', 'pwsh', 'todo_write'];
  const r = registry([...kept, 'dev_inject_plugin', 'mcp__untrusted__x']);
  plugin.apply(r.ctx);
  assert.deepEqual([...r.hidden], ['dev_inject_plugin', 'mcp__untrusted__x']);
  assert.match(fs.readFileSync(log, 'utf8'), /lean known=8 kept=6 dropped=2/);
});

test('MCP 尚未注册时暂缓整批隐藏，等工具注册后保留允许项', async (t) => {
  const { plugin, log } = await load('late-mcp');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = registry(['dev_inject_plugin']);
  plugin.apply(r.ctx);
  assert.equal(r.hidden.size, 0);
  assert.match(fs.readFileSync(log, 'utf8'), /kept=0/);
  r.known.add('mcp__snowluma__qq_send_message');
  t.mock.timers.tick(8000);
  assert.deepEqual([...r.hidden], ['dev_inject_plugin']);
  assert.match(fs.readFileSync(log, 'utf8'), /重试 known=2 kept=1 dropped=1/);
});

test('无法探测清单时保留允许项；逐名隐藏失败有诊断并会重试', async (t) => {
  const { plugin, log } = await load('fallback');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const keep = ['pwsh', 'bash', 'read', 'write'];
  const r = registry(keep, { canProbe: false });
  plugin.apply(r.ctx);
  assert.equal(r.hidden.size, 0, '兜底不能隐藏执行期允许的工具');
  assert.match(fs.readFileSync(log, 'utf8'), /restrict ok=0 failed=\d+/);
  r.known.add('dev_inject_plugin');
  t.mock.timers.tick(3000);
  assert.deepEqual([...r.hidden], ['dev_inject_plugin']);
  assert.match(fs.readFileSync(log, 'utf8'), /延迟重试 ok=1/);
});

test('桌面版工具在正常和逐名隐藏两种路径均按精干版策略处理', async t => {
  const { plugin } = await load('desktop');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kept = ['read', 'pwsh', 'mcp__web-search-safe__web_search'];
  const excluded = Object.values(DESKTOP_TOOL_SOURCES).flat();
  for (const canProbe of [true, false]) {
    const tools = registry([...kept, ...excluded], { canProbe });
    plugin.apply(tools.ctx);
    assert.deepEqual(tools.hidden, new Set(excluded));
    for (const name of kept) assert.equal(tools.guard({ name }), undefined, name);
    for (const name of excluded) assert.match(tools.guard({ name }), /拒绝|不在/, name);
  }
});

test('执行期保留当前精干版清单与会话绑定，未知与管理工具继续被拒绝', async () => {
  const { plugin } = await load('guard');
  const r = registry(['bash']);
  plugin.apply(r.ctx);
  const guard = r.guard;
  for (const name of ['bash', 'pwsh', 'read', 'edit_image', 'ask_user_question', 'mcp__web-search-safe__web_search']) {
    assert.equal(guard({ name }), undefined, name);
  }
  for (const name of ['dev_inject_plugin', 'dev_install_package', 'dsh_snapshot', 'mcp__untrusted__x']) {
    assert.match(guard({ name }), /不在 QQ 精干版名单内/, name);
  }
  const send = { name: 'mcp__snowluma__qq_send_message', agent: { id: 'qqb-g-1' } };
  assert.equal(guard({ ...send, arguments: { target: 'group:1' } }), undefined);
  assert.equal(guard({ ...send, arguments: { key: 'group:1', target: 'group:01' } }), undefined);
  for (const args of [{}, { target: 'group:2' }, { key: 'group:1', target: 'group:2' }]) {
    assert.equal(guard({ ...send, arguments: args }), '该会话不可用');
  }
  for (const [tool, field, kind] of [
    ['qq_send_group_message', 'groupId', 'group'], ['qq_reply', 'groupId', 'group'],
    ['qq_send_private_message', 'userId', 'private'], ['qq_send_burst', 'groupId', 'group']
  ]) {
    const exec = { name: 'mcp__snowluma__' + tool, agent: { id: 'qqb-' + (kind === 'group' ? 'g' : 'p') + '-1' } };
    assert.equal(guard({ ...exec, arguments: { [field]: '1' } }), undefined);
    assert.equal(guard({ ...exec, arguments: { [field]: '2', target: kind + ':1' } }), '该会话不可用');
    assert.equal(guard({ name: exec.name, arguments: { [field]: '1' } }), '该会话不可用');
  }
  assert.match(guard({ name: '' }), /工具名无效/);
});

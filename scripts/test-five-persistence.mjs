import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createVideoDeliveryTracker } from '../src/video-delivery.js';
import { registerMemoryRoutes } from '../src/console/memory.js';
import { registerSessionActionRoutes } from '../src/console/session-actions.js';
import { runWorkspaceReset } from '../src/workspace-reset.js';

test('首次图片事件保留旧的未确认回执，坏账本不被空快照覆盖', t => {
  fs.mkdirSync('.tmp', { recursive: true });
  const dir = fs.mkdtempSync('.tmp/ledger-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'media.json');
  const write = (name, data) => fs.writeFileSync(name, JSON.stringify(data));
  const record = { key: 'group:1', status: 'unconfirmed', at: Date.now(), ids: ['bili:demo'] };
  const initial = { records: [record], events: [{ status: 'sent', at: Date.now(), scope: 'group:1' }] };
  write(file, initial);
  const append = () => createVideoDeliveryTracker({ file, write }).recordMedia({
    scope: 'group:1', status: 'sent', mediaType: 'image'
  });
  assert.equal(append(), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.records[0].status, 'unconfirmed');
  assert.equal(saved.events.length, 2);
  for (const broken of ['{', '{"records":{}}']) {
    fs.writeFileSync(file, broken);
    assert.equal(append(), false);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  }
});

test('群记忆更新落盘失败时不报告持久化成功', async () => {
  const routes = {};
  registerMemoryRoutes((method, key, fn) => { routes[key] = fn; }, {
    getSocialV2State: () => ({}), memoryScopeFor: () => 'guest', appendMemoryV2() {},
    saveSocialV2State: () => false, formatMemoryV2: () => ''
  });
  let reply;
  await routes['/api/socialV2/memory-append']({
    req: { headers: {} }, readBody: async () => ({ key: 'group:1', category: 'activeTopic', content: 'test' }),
    sendJson: data => { reply = data; }
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.persisted, false);
});

test('远端已完成、本地清空保存失败时返回部分失败', async () => {
  const result = await runWorkspaceReset({
    api: { sessions: { list: () => ({ items: [] }) } }, withTimeout: p => p, unwrap: x => x,
    backup() {}, bumpEpoch() {}, clearLocal: () => false
  });
  assert.equal(result.ok, false);
  assert.equal(result.archivedCount, 0);
});

test('清空后重试只保存当前状态，不重复归档新会话', async () => {
  const routes = {};
  let saved = false, resets = 0;
  registerSessionActionRoutes((m, url, h) => { routes[url] = h; }, {
    groupState: { writable: true }, log() {}, persistWorkspaceState: () => saved,
    async resetChatWorkspace() {
      resets++;
      return { ok: false, code: 'local_save_failed', archivedCount: 2, stoppedCount: 2 };
    }
  });
  const call = async () => {
    let reply;
    await routes['/api/workspace/reset']({ sendJson: x => { reply = x; } });
    return reply;
  };
  assert.equal((await call()).ok, false);
  assert.equal((await call()).ok, false);
  saved = true;
  assert.equal((await call()).retriedSave, true);
  assert.equal(resets, 1);
});

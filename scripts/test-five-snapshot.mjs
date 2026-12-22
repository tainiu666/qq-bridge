import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWakeTimesV2, snapshotTail } from '../src/group-state.js';

test('normalizeWakeTimesV2 过滤、排序、截断且不修改输入', () => {
  const now = 1_000_000_000_000;
  const sorted = [now - 3000, now - 2000, now - 1000];
  const normalized = normalizeWakeTimesV2(sorted, now);
  assert.deepEqual(normalized, sorted);
  assert.notEqual(normalized, sorted);

  const raw = [now - 1000, 'bad', now - 3000, now + 1, now - 2000, now - 3_600_000];
  const before = raw.slice();
  assert.deepEqual(normalizeWakeTimesV2(raw, now), [now - 3000, now - 2000, now - 1000]);
  assert.deepEqual(raw, before);

  const many = Array.from({ length: 205 }, (_, i) => now - 10_000 + i * 10);
  const capped = normalizeWakeTimesV2(many, now);
  assert.equal(capped.length, 200);
  assert.equal(capped[0], many[5]);
  assert.equal(capped.at(-1), many.at(-1));
  many.push(now);
  assert.equal(capped.at(-1), now - 7960);
});

test('snapshotTail 未超上限不复制，超限取尾部独立副本', () => {
  const short = [1, 2];
  assert.equal(snapshotTail(short, 2), short);

  const long = [1, 2, 3];
  const tail = snapshotTail(long, 2);
  assert.deepEqual(tail, [2, 3]);
  assert.notEqual(tail, long);
  long.push(4);
  assert.deepEqual(tail, [2, 3]);
});

import { openGroupMirror, createGroupState } from '../src/group-state.js';
test('nested changes, failed saves and deletions cannot disappear behind cached rows', () => {
  let reject = false, writes = 0, disk;
  const state = createGroupState({
    cfg: { socialV2: {} }, fs: {}, SOCIAL_V2_FILE: 'virtual', log() {},
    atomicWriteTextSynced(_, text) {
      if (reject) throw Error('disk full');
      disk = JSON.parse(text);
      writes++;
    },
    rememberAgentToken() {}, canonicalV2Key: k => k, baseKeyOfConv: k => k,
    configWakeConfigForV2: () => null, scheduleProactiveCheckV2() {}, setupSleepTimerV2() {}, clearTimeout() {}
  });
  const key = 'group:42';
  const row = state.getSocialV2State(key);
  row.recentMessages.push({text:'old'});
  assert.ok(state.saveSocialV2State());
  assert.ok(state.saveSocialV2State());
  assert.equal(writes, 1);
  row.recentMessages[0].text = 'new';
  reject = true;
  assert.equal(state.saveSocialV2State(), false);
  reject = false;
  assert.ok(state.saveSocialV2State());
  assert.equal(disk.conversations[key].recentMessages[0].text, 'new');
  state.socialV2.conversations.delete(key);
  const next = state.getSocialV2State('group:99');
  next.unread.push({ text: 'replacement' });
  reject = true;
  assert.equal(state.saveSocialV2State(), false);
  reject = false;
  assert.ok(state.saveSocialV2State());
  assert.deepEqual(Object.keys(disk.conversations), ['group:99']);
  assert.equal(disk.conversations['group:99'].unread[0].text, 'replacement');
  state.socialV2.conversations.clear();
  assert.ok(state.saveSocialV2State());
  assert.deepEqual(disk.conversations, {});
});

test('SQLite shadow follows durable JSON across update, deletion, reset and rollback', async t => {
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(join(tmpdir(), 'group-mirror-'));
  const file = join(root, 'social.json');
  const state = createGroupState({
    cfg: { socialV2: {} }, fs, SOCIAL_V2_FILE: file, shadow: true, log() {},
    atomicWriteTextSynced: (path, data) => fs.writeFileSync(path, data),
    rememberAgentToken() {}, canonicalV2Key: k => k, baseKeyOfConv: k => k,
    configWakeConfigForV2: () => null, scheduleProactiveCheckV2() {}, setupSleepTimerV2() {}, clearTimeout() {}
  });
  const replica = openGroupMirror(file + '.shadow.sqlite');
  t.after(() => {
    state.closeMirror();
    replica.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function verify() {
    assert.ok(state.saveSocialV2State());
    assert.deepEqual(replica.snapshot(), JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  const row = state.getSocialV2State('group:42');
  row.recentMessages.push({ text: 'old' });
  state.getSocialV2State('group:43');
  verify();
  row.recentMessages[0].text = 'new';
  state.socialV2.conversations.delete('group:43');
  state.socialV2.paused = true;
  verify();
  const saved = replica.snapshot();
  assert.throws(() => replica.commit([['bad', { text: null }]], ['group:42'], false));
  assert.deepEqual(replica.snapshot(), saved);
  state.socialV2.conversations.clear();
  state.socialV2.paused = false;
  state.resetCheckpoint();
  assert.deepEqual(replica.snapshot(), { conversations: {}, paused: false });
});

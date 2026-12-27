import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVENT_TABLE } from '../src/emotion/events.js';
import { EVENT_PRECEDENCE, ATTACK_IDS, STRUCTURAL_IDS, isAttackEvent, isStructuralEvent, resolveAppraisalConflicts } from '../src/emotion/priority.js';
import { readEmotionFile, writeWithBackup, backupPathFor } from '../src/emotion/storage.js';
import { appraise } from '../src/emotion/appraisal.js';
import { observe } from '../src/emotion/engine.js';
import { emptyEmotionStore, normalizeEmotionConfig, emotionKey } from '../src/emotion/state.js';

test('优先级表覆盖全部事件且冻结', () => {
  assert.ok(Object.isFrozen(EVENT_PRECEDENCE));
  assert.ok(Object.isFrozen(ATTACK_IDS));
  assert.ok(Object.isFrozen(STRUCTURAL_IDS));
  const ids = Object.keys(EVENT_TABLE);
  for (const id of ids) assert.ok(EVENT_PRECEDENCE.includes(id), '优先级表缺事件: ' + id);
  for (const id of EVENT_PRECEDENCE) assert.ok(ids.includes(id), '优先级表有多余事件: ' + id);
  assert.equal(new Set(EVENT_PRECEDENCE).size, EVENT_PRECEDENCE.length);
  for (const id of ATTACK_IDS) assert.ok(EVENT_PRECEDENCE.includes(id), '攻击集合不在表中: ' + id);
  for (const id of STRUCTURAL_IDS) assert.ok(EVENT_PRECEDENCE.includes(id), '结构化集合不在表中: ' + id);
  assert.ok(isAttackEvent('dirty_talk'));
  assert.ok(!isStructuralEvent('dirty_talk'));
});

test('攻击压制道歉、语义不确定只留结构化事件', () => {
  const events = [{ id: 'insult', rel: -1, weight: 1 }, { id: 'apology', rel: 1, weight: 1 }];
  assert.deepEqual(resolveAppraisalConflicts(events, {}).map(e => e.id), ['insult']);
  const mixed = [{ id: 'praise', rel: 1, weight: 1 }, { id: 'poke', rel: 0, weight: 1 }, { id: 'sticker', rel: 0.4, weight: 1 }];
  assert.deepEqual(resolveAppraisalConflicts(mixed, { uncertain: true }).map(e => e.id), ['poke', 'sticker']);
  assert.deepEqual(resolveAppraisalConflicts(mixed, { uncertain: false }).map(e => e.id), ['praise', 'poke', 'sticker']);
});

test('appraise 走统一冲突裁决后事件不变', () => {
  const cfg = { mode: 'default', silenceMinutes: 180, lateNightCooldownMin: 120 };
  const run = (text) => appraise({ text, isOwner: false, addressedToSelf: true, hour: 12, gapMinutes: 1 }, cfg, { affinity: 40 });
  assert.deepEqual(run('你真蠢，谢谢').events.map(e => e.id), ['insult', 'thanks']);
  assert.equal(run('抱抱').events[0].id, 'hug');
  assert.ok(run('我讨厌语音，你真蠢').events.some(e => e.id === 'insult'));
});

test('读取主库：ok / missing / recovered / corrupt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-emotion-'));
  try {
    const file = path.join(dir, 'emotion.json');
    assert.equal(readEmotionFile(file).status, 'missing');
    fs.writeFileSync(file, '{"convs":{}}');
    assert.equal(readEmotionFile(file).status, 'ok');
    fs.writeFileSync(backupPathFor(file), '{"convs":{"x":1},"users":{}}');
    fs.writeFileSync(file, '{broken');
    const rec = readEmotionFile(file);
    assert.equal(rec.status, 'recovered');
    assert.deepEqual(rec.value, { convs: { x: 1 }, users: {} });
    fs.rmSync(backupPathFor(file));
    assert.equal(readEmotionFile(file).status, 'corrupt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('写入先滚动备份，损坏的主库不覆盖好备份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-emotion-'));
  try {
    const file = path.join(dir, 'emotion.json');
    const write = (f, p) => fs.writeFileSync(f, JSON.stringify(p));
    fs.writeFileSync(file, JSON.stringify({ v: 1 }));
    writeWithBackup(file, { v: 2 }, { write });
    assert.deepEqual(JSON.parse(fs.readFileSync(backupPathFor(file), 'utf8')), { v: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 });
    fs.writeFileSync(file, '{broken');
    writeWithBackup(file, { v: 3 }, { write });
    assert.deepEqual(JSON.parse(fs.readFileSync(backupPathFor(file), 'utf8')), { v: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 3 });
    assert.throws(() => writeWithBackup(file, {}, {}), /requires options\.write/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guest 同句性冒犯压制正向收益，与 appraisal 同口径', () => {
  const key = 'group:42', uid = '111';
  const run = (text) => {
    const store = emptyEmotionStore();
    const cfg = { ...normalizeEmotionConfig(), ownerQQ: '222' };
    const r = observe(store, { text, userId: uid, convKey: key, cfg, atMs: Date.now(), addressedToSelf: true, hour: 12, dedup: true, messageId: 'm1' });
    return { ids: (r.events || []).map(e => e.id), aff: store.users[emotionKey(key, uid)]?.affinity ?? 0 };
  };
  const thanks = run('谢谢');
  assert.ok(thanks.aff > 0);
  const attackThanks = run('操你，谢谢');
  assert.ok(!attackThanks.ids.includes('thanks'), '攻击同句的感谢不应生效：' + attackThanks.ids.join(','));
  assert.ok(attackThanks.aff <= 0);
  const plainAttack = run('操你');
  assert.deepEqual(attackThanks.ids, plainAttack.ids);
  assert.equal(attackThanks.aff, plainAttack.aff);
});

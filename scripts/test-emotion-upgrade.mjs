import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEmotionConfig, emptyEmotionStore, snapshotOf, emotionKey } from '../src/emotion/state.js';
import { observe } from '../src/emotion/engine.js';
import { renderMoodPrompt, formatEmotionPrompt, expressionFor, promptInvariantMisses, PROMPT_RULES } from '../src/emotion/prompt.js';

const now = Date.now();
const key = 'group:42';
const baseCfg = normalizeEmotionConfig();
const baseMood = { joy: 0.06, anger: 0.06, hurt: 0.06, shy: 0.06, lust: 0.06, tired: 0.06, bored: 0.06, smug: 0.06 };

test('privateScope 默认 fixed：私聊心情固定满值、不记事件', () => {
  const cfg = normalizeEmotionConfig();
  assert.equal(cfg.privateScope, 'fixed');
  const store = emptyEmotionStore();
  const snap = snapshotOf(store, 'private:42', cfg, now);
  assert.equal(snap.mood.joy, 1);
  assert.equal(snap.mood.lust, 0.88);
  const out = observe(store, { cfg, convKey: 'private:42', userId: '42', text: '谢谢你', isOwner: true, addressedToSelf: true, atMs: now, messageId: 'p1' });
  assert.equal(out.reason, 'private-skip');
  assert.equal(out.changed, false);
});

test('privateScope=full：私聊走事件记账与正常衰减', () => {
  const cfg = normalizeEmotionConfig({ privateScope: 'full' });
  assert.equal(cfg.privateScope, 'full');
  const store = emptyEmotionStore();
  const out = observe(store, { cfg, convKey: 'private:42', userId: '42', name: '主人', text: '谢谢你', isOwner: true, addressedToSelf: true, atMs: now, messageId: 'p1', hour: 12 });
  assert.ok((out.events || []).some(e => e.id === 'thanks'), '私聊 full 模式应记到 thanks');
  const snap = snapshotOf(store, 'private:42', cfg, now + 1000);
  assert.ok(snap.mood.joy < 1, '不应固定返回满值 joy：' + snap.mood.joy);
  const rel = store.users[emotionKey('private:42', '42')];
  assert.ok(rel && rel.affinity > 0, '好感应被记账');
});

test('expressionFor 在私聊只在 full 模式放行', () => {
  const fixed = normalizeEmotionConfig();
  const full = normalizeEmotionConfig({ privateScope: 'full' });
  const store = emptyEmotionStore();
  assert.equal(expressionFor(store, 'private:42', fixed, '42', now, true), null);
  assert.ok(expressionFor(store, 'private:42', full, '42', now, true));
});

test('提示词不变式：各档心情下底线句子仍在', () => {
  for (const patch of [{ joy: 1 }, { anger: 1, hurt: 1 }, { lust: 1, shy: 1 }, { tired: 1, bored: 1 }, {}]) {
    const snap = { mood: { ...baseMood, ...patch }, valence: 0, arousal: 0.5 };
    const text = renderMoodPrompt(snap, baseCfg, {});
    assert.deepEqual(promptInvariantMisses(text, {}), [], '缺不变式: ' + JSON.stringify(patch));
    assert.ok(text.includes('不许拿情绪当借口不干'));
    const groupText = renderMoodPrompt(snap, baseCfg, { group: true });
    assert.deepEqual(promptInvariantMisses(groupText, { group: true }), [], '缺群聊不变式: ' + JSON.stringify(patch));
    const ownerText = renderMoodPrompt(snap, baseCfg, { ownerReply: true });
    assert.deepEqual(promptInvariantMisses(ownerText, { ownerReply: true }), [], '缺主人不变式: ' + JSON.stringify(patch));
  }
  assert.equal(typeof PROMPT_RULES.ownerDuty('爸爸'), 'string');
});

test('提示词不变式：记仇段仍在且不对主人渲染', () => {
  const store = emptyEmotionStore();
  observe(store, { cfg: baseCfg, convKey: key, userId: '111', name: '王五', text: '你真蠢', addressedToSelf: true, atMs: now, messageId: 'g1', hour: 12 });
  observe(store, { cfg: baseCfg, convKey: key, userId: '111', name: '王五', text: '你个废物', addressedToSelf: true, atMs: now + 61000, messageId: 'g2', hour: 12 });
  const text = formatEmotionPrompt(store, key, baseCfg, { ownerQQ: '222', ownerLabel: '爸爸', nowMs: now + 120000 });
  assert.ok(text.includes('【脾气·记仇名单】'), '应有记仇名单：' + text.slice(0, 200));
  assert.deepEqual(promptInvariantMisses(text, { group: true, grudge: true }), []);
  const ownerText = formatEmotionPrompt(store, key, baseCfg, { ownerQQ: '222', ownerLabel: '爸爸', ownerReply: true, nowMs: now + 120000 });
  assert.ok(!ownerText.includes('记仇名单'));
  assert.deepEqual(promptInvariantMisses(ownerText, { ownerReply: true }), []);
});

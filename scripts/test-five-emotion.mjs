// 离线合成验收；运行：node --test scripts/test-emotion-35-reset-items.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideExpression } from '../src/emotion/expression.js';
import { formatEmotionPrompt, emptyEmotionStore, normalizeEmotionConfig, emotionKey } from '../src/emotion.js';

const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const ZERO_BOND = { trust: 0, familiarity: 0, comfort: 0, intimacy: 0, respect: 0, disappointment: 0 };

test('decideExpression：清分归零的 bond 主动性回到中性 0.5', () => {
  const p = decideExpression({ at: T0, affinity: 0, grudge: 0, bond: { ...ZERO_BOND, resetAt: T0 - 1000 } });
  assert.equal(p.initiative, 0.5);
  assert.equal(p.attitude, '平常');
});

test('decideExpression：未清分全零 bond 保持旧行为，高值仍抬升', () => {
  const cold = decideExpression({ at: T0, affinity: 0, grudge: 0, bond: { ...ZERO_BOND } });
  assert.equal(cold.initiative, 0.43);
  const warm = decideExpression({
    at: T0, affinity: 0, grudge: 0,
    bond: { ...ZERO_BOND, trust: 100, familiarity: 100, comfort: 100, intimacy: 100, respect: 100, resetAt: T0 - 1000 }
  });
  assert.ok(warm.initiative > 0.5);
});

test('formatEmotionPrompt：主动关心遇缺 items 旧 episodes 不抛错', () => {
  const key = 'group:42', uid = '111';
  const store = emptyEmotionStore();
  store.users[emotionKey(key, uid)] = {
    convKey: key, userId: uid, name: '合成',
    episodes: { lastFollowedAt: T0 - 3600000, noFollow: false, muted: [] } // 故意没有 items
  };
  const cfg = { ...normalizeEmotionConfig(), mode: 'v3', v31: true, enabled: true };
  const out = formatEmotionPrompt(store, key, cfg, { nowMs: T0, followUpUserId: uid, ownerQQ: '222', ownerLabel: '主人' });
  assert.equal(typeof out, 'string');
});

test('formatEmotionPrompt：episodes.items 非数组同样不抛错', () => {
  const key = 'group:42', uid = '112';
  const store = emptyEmotionStore();
  store.users[emotionKey(key, uid)] = {
    convKey: key, userId: uid, name: '合成',
    episodes: { lastFollowedAt: T0 - 3600000, noFollow: false, muted: [], items: null }
  };
  const cfg = { ...normalizeEmotionConfig(), mode: 'v3', v31: true, enabled: true };
  const out = formatEmotionPrompt(store, key, cfg, { nowMs: T0, followUpUserId: uid, ownerQQ: '222' });
  assert.equal(typeof out, 'string');
});

// 回归：长文本按截断后判重；成员印象 traits/条目容量在 append 与 edit 两条路径统一。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryPrompt, MEMORY_LIMITS, appendMemory, updateMemory, ensureMemoryBucket } from '../src/group-memory.js';

const NOW = 1_700_000_000_000;
const pass = (v) => v;
const trunc = (v, max) => String(v).slice(0, max);
const opts = (now = NOW) => ({ now, redact: pass, truncate: trunc });

test('超长 activeTopic 重记按截断后文本判重', () => {
  const state = {};
  const long = '话'.repeat(MEMORY_LIMITS.topicTextChars + 40);
  appendMemory(state, 'activeTopic', long, {}, 'guest', opts(NOW));
  appendMemory(state, 'activeTopic', long, {}, 'guest', opts(NOW + 1000));
  const topics = ensureMemoryBucket(state, 'guest').activeTopics;
  assert.equal(topics.length, 1);
  assert.equal(topics[0].text.length, MEMORY_LIMITS.topicTextChars);
  assert.equal(topics[0].lastMentionAt, NOW + 1000);
});

test('超长 pendingThought 重记按截断后文本判重', () => {
  const state = {};
  const long = '想'.repeat(MEMORY_LIMITS.thoughtTextChars + 40);
  appendMemory(state, 'pendingThought', long, {}, 'guest', opts(NOW));
  appendMemory(state, 'pendingThought', long, {}, 'guest', opts(NOW + 1000));
  const thoughts = ensureMemoryBucket(state, 'guest').pendingThoughts;
  assert.equal(thoughts.length, 1);
  assert.equal(thoughts[0].text.length, MEMORY_LIMITS.thoughtTextChars);
});

test('成员印象 append：traits 满 10 条后新特质挤掉最旧，不溢出', () => {
  const state = {};
  for (let i = 0; i < MEMORY_LIMITS.traits; i += 1) {
    appendMemory(state, 'memberImpression', `特质${i}`, { target: '阿青' }, 'guest', opts(NOW + i));
  }
  appendMemory(state, 'memberImpression', '新特质', { target: '阿青' }, 'guest', opts(NOW + 100));
  let traits = ensureMemoryBucket(state, 'guest').memberImpressions['阿青'].traits;
  assert.equal(traits.length, MEMORY_LIMITS.traits);
  assert.ok(traits.includes('新特质'));
  assert.ok(!traits.includes('特质0'));
  appendMemory(state, 'memberImpression', '新特质', { target: '阿青' }, 'guest', opts(NOW + 200));
  traits = ensureMemoryBucket(state, 'guest').memberImpressions['阿青'].traits;
  assert.equal(traits.length, MEMORY_LIMITS.traits);
});

test('成员印象 edit：特质同一 10 条上限与去重', () => {
  const state = {};
  appendMemory(state, 'memberImpression', '起点', { target: '甲' }, 'guest', opts(NOW));
  const many = Array.from({ length: 12 }, (_, i) => `u${i}`).join('，');
  assert.equal(updateMemory(state, 'guest', {
    category: 'memberImpression', oldContent: '', newContent: many, target: '甲', cleanNewExtra: {}
  }), null);
  const traits = ensureMemoryBucket(state, 'guest').memberImpressions['甲'].traits;
  assert.deepEqual(traits, Array.from({ length: 10 }, (_, i) => `u${i}`));
});

test('成员印象 50 条上限：append 与改名共用淘汰规则', () => {
  const state = {};
  for (let i = 0; i < MEMORY_LIMITS.memberImpressions; i += 1) {
    appendMemory(state, 'memberImpression', 't', { target: `人${i}` }, 'guest', opts(NOW + i));
  }
  appendMemory(state, 'memberImpression', 't', { target: '新人' }, 'guest', opts(NOW + 999));
  let imp = ensureMemoryBucket(state, 'guest').memberImpressions;
  assert.equal(Object.keys(imp).length, MEMORY_LIMITS.memberImpressions);
  assert.ok(!('人0' in imp));
  assert.ok('新人' in imp);
  assert.equal(updateMemory(state, 'guest', {
    category: 'memberImpression', oldContent: '', target: '人5', cleanNewExtra: { target: '改名' }
  }), null);
  imp = ensureMemoryBucket(state, 'guest').memberImpressions;
  assert.equal(Object.keys(imp).length, MEMORY_LIMITS.memberImpressions);
  assert.ok('改名' in imp);
});

test('edit 改名校验：撞已有条目合并 traits 与互动次数', () => {
  const state = {};
  appendMemory(state, 'memberImpression', '爱猫', { target: '甲' }, 'guest', opts(NOW));
  appendMemory(state, 'memberImpression', '爱狗', { target: '乙' }, 'guest', opts(NOW + 1));
  appendMemory(state, 'memberImpression', '爱鱼', { target: '乙' }, 'guest', opts(NOW + 2));
  assert.equal(updateMemory(state, 'guest', {
    category: 'memberImpression', oldContent: '', target: '甲', cleanNewExtra: { target: '乙' }
  }), null);
  const imp = ensureMemoryBucket(state, 'guest').memberImpressions;
  assert.equal(imp['甲'], undefined);
  assert.deepEqual(imp['乙'].traits, ['爱猫', '爱狗', '爱鱼']);
  assert.equal(imp['乙'].interactionCount, 3);
});

test('edit 缺省 cleanNewExtra 不抛错，正文按对应上限截断', () => {
  const state = {};
  const long = '题'.repeat(MEMORY_LIMITS.topicTextChars + 20);
  appendMemory(state, 'activeTopic', long, {}, 'guest', opts(NOW));
  assert.equal(updateMemory(state, 'guest', {
    category: 'activeTopic', oldContent: trunc(long, MEMORY_LIMITS.topicTextChars), newContent: long
  }), null);
  const topics = ensureMemoryBucket(state, 'guest').activeTopics;
  assert.equal(topics.length, 1);
  assert.equal(topics[0].text.length, MEMORY_LIMITS.topicTextChars);
});

test('memory prompts isolate scopes and enforce sanitizer on snapshots', () => {
  const state = {};
  for (const key of ['guest', 'owner']) ensureMemoryBucket(state, key).activeTopics.push({ text: key });
  const { formatMemoryV2, formatMemoryBucketV2 } = createMemoryPrompt(s => '[' + s + ']');
  assert.equal(formatMemoryV2(null), '');
  assert.match(formatMemoryV2(state), /\[guest\]/);
  assert.doesNotMatch(formatMemoryV2(state), /owner/);
  assert.match(formatMemoryV2(state, 'owner', null), /\[owner\]/);
  assert.equal(formatMemoryBucketV2(state.memory.owner, { sanitize: String }), formatMemoryV2(state, 'owner'));
  assert.throws(() => createMemoryPrompt(null), TypeError);
});

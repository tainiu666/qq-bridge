// 离线验证 group-state 保存路径：重复保存复用大字段序列化，且仍能发现原地深层改动、删除、顺序、
// 失败重试与原子写语义。只使用本单 .dispatch-tmp 下的临时文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGroupState } from '../src/group-state.js';

const jobDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(jobDir, '.dispatch-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const workDir = fs.mkdtempSync(path.join(tmpRoot, 'perf-state-'));
const file = path.join(workDir, 'social-v2.json');

const writes = [];
let failNextWrite = false;
const logs = [];
const api = createGroupState({
  cfg: { socialV2: { paused: false, send: {}, wake: { recommendedDefaultInfinite: true } } },
  fs,
  SOCIAL_V2_FILE: file,
  atomicWriteTextSynced(target, text) {
    if (failNextWrite) { failNextWrite = false; throw new Error('simulated atomic write failure'); }
    writes.push({ target, text });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  },
  rememberAgentToken() {},
  log(...args) { logs.push(args.join(' ')); },
  shadow: false,
  canonicalV2Key: (key) => (/^(group|private):\d+$/.test(key) ? key : null),
  baseKeyOfConv: (key) => String(key ?? '').replace(/#guest$/, ''),
  configWakeConfigForV2: () => null,
  scheduleProactiveCheckV2() {},
  setupSleepTimerV2() {},
  clearTimeout() {}
});

function fillConversation(key, tag) {
  const st = api.getSocialV2State(key);
  st.recentMessages = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1, sender: `user${i}`, text: `${tag}-recent-${i}-` + 'x'.repeat(64),
    isSelf: i % 2 === 0, forwardIds: [], time: 1700000000000 + i
  }));
  st.unread = Array.from({ length: 100 }, (_, i) => ({
    seq: 300 + i, sender: `u${i}`, text: `${tag}-unread-${i}-` + 'y'.repeat(48),
    isSelf: false, forwardIds: [], time: 1700001000000 + i
  }));
  st.pendingCatchup = Array.from({ length: 60 }, (_, i) => ({
    seq: 500 + i, sender: `c${i}`, text: `${tag}-catchup-${i}-` + 'z'.repeat(40),
    isSelf: false, forwardIds: [], time: 1700002000000 + i
  }));
  st.modelSeenSeqs = new Set(Array.from({ length: 300 }, (_, i) => i + 1));
  for (let i = 0; i < 40; i++) {
    st.memory.owner.activeTopics.push({ text: `${tag}-topic-${i}-` + 't'.repeat(32), at: 1700003000000 + i });
  }
  for (let i = 0; i < 15; i++) {
    st.memory.guest.memberImpressions[`member${i}`] = `${tag}-impression-${i}-` + 'm'.repeat(24);
  }
  if (!api.seenForwardIds.has(key)) api.seenForwardIds.set(key, new Set());
  for (let i = 0; i < 500; i++) api.seenForwardIds.get(key).add(`${tag}-fwd-${i}-` + 'f'.repeat(16));
  return st;
}

function latest() { return JSON.parse(writes.at(-1).text); }

try {
  const st1 = fillConversation('group:1001', 'a');
  fillConversation('group:1002', 'b');
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 1);
  const firstText = writes[0].text;
  const first = JSON.parse(firstText);
  assert.equal(writes[0].target, file);
  assert.equal(first.paused, false);
  assert.equal(first.conversations['group:1001'].recentMessages.length, 200);
  assert.equal(first.conversations['group:1002'].recentMessages.length, 200);
  assert.equal(first.conversations['group:1001'].seenForwardIds.length, 500);
  assert.equal(first.conversations['group:1001'].memory.owner.activeTopics.length, 40);

  // 1) 重复保存无变化：不写盘，且只序列化小字段（大字段缓存命中）。
  let serializedChars = 0;
  const realStringify = JSON.stringify;
  JSON.stringify = function patched(...args) {
    const out = realStringify.apply(this, args);
    if (typeof out === 'string') serializedChars += out.length;
    return out;
  };
  try {
    for (let i = 0; i < 3; i++) assert.equal(api.saveSocialV2State(), true);
  } finally {
    JSON.stringify = realStringify;
  }
  assert.equal(writes.length, 1, 'no-op saves must not rewrite the file');
  assert.ok(serializedChars < firstText.length * 0.1,
    `cached fields should avoid reserializing the row (serialized ${serializedChars} of ${firstText.length})`);

  // 2) 原地深层修改必须被检测到。
  st1.recentMessages[10].text += ' [in-place]';
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 2);
  assert.ok(latest().conversations['group:1001'].recentMessages[10].text.endsWith('[in-place]'));
  assert.deepEqual(latest().conversations['group:1002'], first.conversations['group:1002']);

  // 3) 数组顺序变化必须被检测到。
  const [m0, m1] = [st1.recentMessages[0], st1.recentMessages[1]];
  st1.recentMessages[0] = m1;
  st1.recentMessages[1] = m0;
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 3);
  assert.equal(latest().conversations['group:1001'].recentMessages[0].text, m1.text);
  assert.equal(latest().conversations['group:1001'].recentMessages[1].text, m0.text);

  // 4) memory 这类嵌套大字段的原地深层修改。
  st1.memory.owner.activeTopics[5].text += ' [memory]';
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 4);
  assert.ok(latest().conversations['group:1001'].memory.owner.activeTopics[5].text.endsWith('[memory]'));

  // 5) 删除（数组元素与会话）必须被检测到。
  const droppedSeq = st1.unread[0].seq;
  st1.unread.splice(0, 1);
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 5);
  assert.equal(latest().conversations['group:1001'].unread.length, 99);
  assert.equal(latest().conversations['group:1001'].unread[0].seq, droppedSeq + 1);
  api.socialV2.conversations.delete('group:1002');
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 6);
  assert.equal(latest().conversations['group:1002'], undefined);
  assert.ok(latest().conversations['group:1001']);

  // 6) 小字段变化（paused）也要落盘。
  api.socialV2.paused = true;
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 7);
  assert.equal(latest().paused, true);

  // 7) 写盘失败：不提交缓存/状态，重试能看到两次改动并完整写入原子文件。
  const beforeFailure = writes.at(-1).text;
  failNextWrite = true;
  st1.recentMessages[0].text += ' [retry-one]';
  assert.equal(api.saveSocialV2State(), false);
  assert.equal(writes.length, 7);
  assert.equal(fs.readFileSync(file, 'utf8'), beforeFailure);
  st1.recentMessages[1].text += ' [retry-two]';
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 8);
  const retried = latest();
  assert.ok(retried.conversations['group:1001'].recentMessages[0].text.endsWith('[retry-one]'));
  assert.ok(retried.conversations['group:1001'].recentMessages[1].text.endsWith('[retry-two]'));
  assert.equal(retried.paused, true);
  assert.equal(fs.readFileSync(file, 'utf8'), writes.at(-1).text);

  // 8) 失败后把状态改回已落盘版本：不应产生多余写入。
  failNextWrite = true;
  st1.recentMessages[2].text += ' [discard]';
  assert.equal(api.saveSocialV2State(), false);
  st1.recentMessages[2].text = st1.recentMessages[2].text.slice(0, -' [discard]'.length);
  assert.equal(api.saveSocialV2State(), true);
  assert.equal(writes.length, 8, 'reverting to the committed state must be a no-op');

  // 9) 每次原子写都是完整可解析快照。
  for (const write of writes) {
    const parsed = JSON.parse(write.text);
    assert.equal(typeof parsed.paused, 'boolean');
    assert.equal(typeof parsed.conversations, 'object');
  }
  console.log('test-perf-state: passed', `(${writes.length} writes, no-op serialization ${serializedChars}/${firstText.length} bytes)`);
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
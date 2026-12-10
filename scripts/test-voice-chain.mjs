// 语音链路单测（2026-12-08）：标记解析 + 串行出站队列的边界。
// 跑法：node scripts/test-voice-chain.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVoiceMarkers, VOICE_MARK_MAX_CHARS } from '../src/voice-marks.js';
import { createVoiceOutbox } from '../src/voice-outbox.js';

test('标记解析：普通 [voice:] 与 [语音:] 都剥干净', () => {
  const a = parseVoiceMarkers('爸爸晚安。[voice:晚安啦，做个好梦]');
  assert.equal(a.text, '爸爸晚安。');
  assert.deepEqual(a.texts, [{ text: '晚安啦，做个好梦' }]);
  assert.deepEqual(a.songs, []);
  const b = parseVoiceMarkers('[语音：嗯，我在呢]');
  assert.equal(b.text, '');
  assert.deepEqual(b.texts, [{ text: '嗯，我在呢' }]);
});

test('标记解析：[sing:] 不会被 voice 规则吞掉', () => {
  const r = parseVoiceMarkers('唱一个 [sing:晴天] 给你听');
  assert.equal(r.text, '唱一个 给你听');
  assert.deepEqual(r.songs, ['晴天']);
  assert.deepEqual(r.texts, []);
});

test('标记解析：白名单参数生效，且可叠加', () => {
  assert.deepEqual(parseVoiceMarkers('[voice:sweet:好呀]').texts, [{ text: '好呀', profile: 'sweet' }]);
  assert.deepEqual(parseVoiceMarkers('[voice:ja:やあ]').texts, [{ text: 'やあ', lang: 'ja' }]);
  assert.deepEqual(parseVoiceMarkers('[voice:sweet:ja:こんばんは]').texts, [{ text: 'こんばんは', profile: 'sweet', lang: 'ja' }]);
  // 顺序不限
  assert.deepEqual(parseVoiceMarkers('[voice:ja:spicy:嗯哼]').texts, [{ text: '嗯哼', profile: 'spicy', lang: 'ja' }]);
});

test('标记解析：白名单外的前缀不吞正文', () => {
  const r = parseVoiceMarkers('[voice:注意:后面有车]');
  assert.deepEqual(r.texts, [{ text: '注意:后面有车' }]);
  const s = parseVoiceMarkers('[voice:horny:嗯]');
  assert.deepEqual(s.texts, [{ text: 'horny:嗯' }]);
});

test('标记解析：空标记剥掉不留、正文空格压缩', () => {
  const r = parseVoiceMarkers('前面  [voice:]   后面');
  assert.equal(r.text, '前面 后面');
  assert.deepEqual(r.texts, []);
});

test('标记解析：超过 200 字的标记不匹配，原样保留', () => {
  const long = '啊'.repeat(VOICE_MARK_MAX_CHARS + 1);
  const r = parseVoiceMarkers('[voice:' + long + ']');
  assert.equal(r.texts.length, 0);
  assert.ok(r.text.includes('啊'));
});

test('标记解析：一条消息可同时带语音与唱歌', () => {
  const r = parseVoiceMarkers('先说话 [voice:嗯] 再唱 [sing:夜曲]');
  assert.equal(r.text, '先说话 再唱');
  assert.equal(r.texts.length, 1);
  assert.deepEqual(r.songs, ['夜曲']);
});

test('队列：一条消息最多入 2 条', () => {
  const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x' }), send: async () => {} });
  const n = q.enqueue('group:1', [{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
  assert.equal(n, 2);
  assert.equal(q.stats.queued, 2);
});

test('队列：并发恒为 1（串行），且跑空后 onIdle 只触发一次', async () => {
  let active = 0;
  let peak = 0;
  let idle = 0;
  const sent = [];
  const q = createVoiceOutbox({
    synthesize: async (text) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return { path: text + '.wav' };
    },
    send: async (key, p) => { sent.push(p); },
    onIdle: () => { idle += 1; }
  });
  q.enqueue('group:1', [{ text: 'a' }, { text: 'b' }]);
  // 再入一次，确认不会开第二个 drain
  q.enqueue('group:1', [{ text: 'c' }]);
  while (q.isBusy() || q.size()) await new Promise((r) => setTimeout(r, 5));
  assert.equal(peak, 1, '同时跑两个合成就说明并发没锁住');
  assert.deepEqual(sent, ['a.wav', 'b.wav', 'c.wav']);
  assert.equal(idle, 1);
  assert.equal(q.stats.done, 3);
});

test('队列：一条失败不影响后续，并计入 failed', async () => {
  const sent = [];
  const q = createVoiceOutbox({
    synthesize: async (text) => {
      if (text === 'bad') throw new Error('合成炸了');
      return { path: text + '.wav' };
    },
    send: async (key, p) => { sent.push(p); }
  });
  q.enqueue('group:1', [{ text: 'bad' }, { text: 'ok' }]);
  while (q.isBusy() || q.size()) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sent, ['ok.wav']);
  assert.equal(q.stats.failed, 1);
  assert.match(q.stats.lastError, /合成炸了/);
  assert.equal(q.stats.done, 1);
});

test('队列：未确认回执不计为已送达或失败，不触发已送达记录', async () => {
  const events = [];
  const delivered = [];
  let finish;
  const idle = new Promise((resolve) => { finish = resolve; });
  const q = createVoiceOutbox({
    synthesize: async (text) => ({ path: text }),
    send: async (_key, file) => file === '未知' ? { sendStatus: 'unconfirmed' } : { message_id: 0 },
    stat: (event) => events.push(event),
    after: (job) => delivered.push(job.text),
    onIdle: finish
  });
  q.enqueue('group:1', ['未知', '送达']);
  await idle;
  assert.equal(q.stats.unconfirmed, 1);
  assert.equal(q.stats.done, 1);
  assert.equal(q.stats.failed, 0);
  assert.deepEqual(delivered, ['送达']);
  assert.deepEqual(events.map((event) => [event.ok, event.sendStatus]), [[false, 'unconfirmed'], [true, 'sent']]);
});

test('队列：空入队不启动 drain、不计数', async () => {
  let calls = 0;
  let idle = 0;
  const q = createVoiceOutbox({
    synthesize: async () => { calls += 1; return { path: 'x' }; },
    send: async () => {},
    onIdle: () => { idle += 1; }
  });
  assert.equal(q.enqueue('group:1', []), 0);
  assert.equal(q.enqueue('group:1', [{ text: '' }, { text: '   ' }]), 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 0);
  assert.equal(idle, 0);
});

test('队列：参数（音色档/语种）与 meta 一起透传给合成', async () => {
  const seen = [];
  const q = createVoiceOutbox({
    synthesize: async (text, opts) => { seen.push({ text, opts }); return { path: 'x' }; },
    send: async () => {}
  });
  q.enqueue('group:9', [{ text: '晚安', profile: 'sweet', lang: 'ja' }], { audience: { userId: 1 } });
  while (q.isBusy() || q.size()) await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].text, '晚安');
  assert.equal(seen[0].opts.profileOverride, 'sweet');
  assert.equal(seen[0].opts.langOverride, 'ja');
  assert.equal(seen[0].opts.convKey, 'group:9');
  assert.deepEqual(seen[0].opts.audience, { userId: 1 });
});

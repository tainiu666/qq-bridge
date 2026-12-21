// 语音链路单测（2026-12-08）：标记解析 + 串行出站队列的边界。
// 跑法：node scripts/test-voice-chain.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVoiceMarkers, VOICE_MARK_MAX_CHARS } from '../src/voice-marks.js';
import { createVoiceOutbox } from '../src/voice-outbox.js';
import { createSingOutbox, sendSongSegments, songReceiptPending, songReviewWarning } from '../src/sing-outbox.js';

test('唱歌：异步接受、损坏和缺 ID 都待核对，明确拒绝和合法 ID 分开处理', () => {
  for (const body of [null, {}, { status: 'async', retcode: 1 }, { status: 'ok', retcode: 0, data: {} }]) {
    assert.equal(songReceiptPending(body), true);
  }
  assert.equal(songReceiptPending({ status: 'failed', retcode: 100 }), false);
  assert.equal(songReceiptPending({ status: 'ok', retcode: 0, data: { message_id: 0 } }), false);
  assert.match(songReviewWarning({ review: { ok: true, pass: false, score: 44 } }), /44/);
  assert.match(songReviewWarning({ review: { ok: true, pass: false, score: 45 } }), /45/);
  assert.equal(songReviewWarning({ review: { ok: true, pass: true, score: 78 } }), '');
});

test('唱歌：只按确认回执扣一次额度，超时和缺回执不重发', async () => {
  const charges = [], calls = [];
  const deps = {
    reserve: () => ok => charges.push(ok), pause: async () => {}, assertAllowed() {},
    send: async (_, name) => {
      calls.push(name);
      if (name === 'timeout') throw new Error('timeout');
      if (name === 'bad') throw new Error('拒绝');
      return { messageId: name === 'ok' ? 0 : null };
    }
  };
  const segments = ['ok', 'timeout', 'bad'].map(name => ({ name }));
  const result = await sendSongSegments('g', { segments }, deps);
  assert.equal(result.landed, 1);
  assert.equal(result.sent[0].messageId, 0);
  assert.equal(result.sent[1].sendStatus, 'unconfirmed');
  assert.equal(result.sent[2].error, '拒绝');
  assert.equal((await sendSongSegments('g', { name: 'missing' }, deps)).unconfirmed, 1);
  assert.deepEqual(charges, [true, false]);
  assert.deepEqual(calls, ['ok', 'timeout', 'bad', 'missing']);
});

test('唱歌：实际发出前绑定失效，保留已送达的分段', async () => {
  let active = true;
  const posted = [], charges = [];
  const result = await sendSongSegments('g', { segments: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] }, {
    reserve: () => ok => charges.push(ok), pause: async () => {},
    assertAllowed() { if (!active) throw new Error('取消'); },
    send: async (_, name, { beforePosting }) => {
      if (name === 'b') active = false;
      beforePosting();
      posted.push(name);
      return { messageId: -2 };
    }
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.sent[0].messageId, -2);
  assert.deepEqual(posted, ['a']);
  assert.deepEqual(charges, [true]);
});

test('唱歌：清空使在途和待唱任务失效，审核失败后仍串行处理新任务', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const rendered = [], sent = [], notices = [];
  const box = createSingOutbox({
    authorized: job => job.account === 1, log() {}, record() {},
    notify: async (_, text) => notices.push(text),
    render: async source => {
      rendered.push(source);
      if (source === 'old') { started.resolve(); await release.promise; }
      return { name: source, review: { ok: source !== 'bad', pass: true, score: 90 } };
    },
    deliver: async (_, info) => {
      sent.push(info.name);
      return { sent: [{}], landed: 1, unconfirmed: 0 };
    }
  });
  const add = source => box.enqueue('g', [source, 'ignored'], { account: 1 });
  assert.equal(add('old'), 1);
  await started.promise;
  add('pending');
  box.clear();
  add('bad');
  add('new');
  await Promise.resolve();
  assert.deepEqual(rendered, ['old']);
  release.resolve();
  await box.idle();
  assert.deepEqual(rendered, ['old', 'bad', 'new']);
  assert.deepEqual(sent, ['new']);
  assert.equal(notices.filter(text => text.includes('没唱成')).length, 1);
  assert.equal(box.snapshot().failed, 1);
  assert.equal(box.snapshot().done, 1);
  assert.equal(box.busy, false);
});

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

test('标记解析：超过 200 字的标记原位退成普通文本，不残留控制标记', () => {
  const long = '啊'.repeat(VOICE_MARK_MAX_CHARS + 1);
  const r = parseVoiceMarkers('测试 [voice:' + long + ']');
  assert.equal(r.texts.length, 0);
  assert.equal(r.text, '测试 ' + long);
  assert.equal(r.text.includes('[voice:'), false);
  assert.equal(r.degraded, 1);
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

const memoryStore = () => {
  let rows = [];
  const snapshots = [];
  return {
    rows: () => rows.map((row) => ({ ...row })),
    snapshots: () => snapshots.map((ids) => ids.slice()),
    read: () => rows.map((row) => ({ ...row })),
    write(next) {
      rows = next.map((row) => ({ ...row }));
      snapshots.push(rows.map((row) => row.id));
      return true;
    }
  };
};

const waitIdle = async (outbox) => {
  while (outbox.isBusy() || outbox.size()) await new Promise((r) => setTimeout(r, 5));
};

test('标记解析：参数写满但没有正文（[voice:sweet:ja]）不朗读', () => {
  const r = parseVoiceMarkers('正文[voice:sweet:ja]');
  assert.equal(r.text, '正文');
  assert.deepEqual(r.texts, []);
  assert.deepEqual(r.songs, []);
  assert.equal(r.degraded, 0);
  const onlyLang = parseVoiceMarkers('[voice:ja]');
  assert.equal(onlyLang.text, '');
  assert.deepEqual(onlyLang.texts, []);
});

test('标记解析：一条消息最多 2 条语音，多出来的原位退成普通文本', () => {
  const r = parseVoiceMarkers('正文[voice:一][voice:二][voice:三]');
  assert.deepEqual(r.texts, [{ text: '一' }, { text: '二' }]);
  assert.equal(r.text, '正文三');
  assert.equal(r.degraded, 1);
});

test('标记解析：退化的正文不带音色/语种参数', () => {
  const long = '呜'.repeat(VOICE_MARK_MAX_CHARS + 1);
  const r = parseVoiceMarkers('[voice:sweet:ja:' + long + ']');
  assert.equal(r.texts.length, 0);
  assert.equal(r.text, long);
  assert.equal(r.text.includes('sweet'), false);
  assert.equal(r.text.includes('ja'), false);
});

test('标记解析：maxTexts 可调，0 表示全部退成普通文本', () => {
  const r = parseVoiceMarkers('[voice:一][voice:二]', { maxTexts: 0 });
  assert.deepEqual(r.texts, []);
  assert.equal(r.text, '一二');
  assert.equal(r.degraded, 2);
});

test('链路：三个标记只合成两条，第三条回到正文', async () => {
  const parsed = parseVoiceMarkers('正文[voice:一][voice:二][voice:三]');
  const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x' }), send: async () => {} });
  assert.equal(q.enqueue('group:1', parsed.texts), 2);
  assert.equal(q.stats.overflow, 0);
  assert.equal(parsed.text, '正文三');
  await waitIdle(q);
});

test('队列：入队超过 2 条要计数并说明，不再静默丢弃', () => {
  const logs = [];
  const q = createVoiceOutbox({
    synthesize: async () => ({ path: 'x' }),
    send: async () => {},
    log: (line) => logs.push(line)
  });
  const added = q.enqueue('group:1', [{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
  assert.equal(added, 2);
  assert.equal(q.stats.overflow, 1);
  assert.ok(logs.some((line) => line.includes('超出每条上限')));
});

test('队列：授权有效也不能补发未知状态，正常待发任务仍按序恢复', async () => {
  const sent = [];
  const q = createVoiceOutbox({
    store: memoryStore(),
    synthesize: async text => ({ path: text }),
    send: async (_key, file) => { sent.push(file); return { message_id: sent.length }; },
  });
  const rows = ['queued', 'unknown', 'sending', 'unconfirmed', 'synthesizing'].map(status =>
    ({ id: 'job-' + status, key: 'group:1', text: status, status }));
  q.restore(rows, { canResume: () => true });
  await waitIdle(q);
  assert.deepEqual(sent, ['queued', 'synthesizing']);
});

test('队列：恢复 51 条按 50 一批，全部进快照并按原顺序自动续完', async () => {
  const store = memoryStore();
  const sent = [];
  const q = createVoiceOutbox({
    synthesize: async (text) => ({ path: text + '.wav' }),
    send: async (key, file) => { sent.push(file); return { message_id: 1 }; },
    store
  });
  const rows = [];
  for (let index = 0; index < 51; index += 1) {
    rows.push({ id: 'v-' + String(index + 1).padStart(2, '0'), key: 'group:1', text: 't' + (index + 1), status: 'queued', at: 1000 + index });
  }
  const plan = q.restore(rows, { canResume: () => true });
  assert.equal(plan.resume, 50);
  assert.equal(plan.deferred, 1);
  assert.equal(plan.dedupe, 0);
  assert.equal(plan.dropped, 0);
  assert.equal(plan.skipped, 0);
  assert.equal(plan.total, 51);
  assert.equal(store.rows().length, 51, '第一次回写就必须保住全部 51 条');
  assert.equal(q.backlog(), 1);
  await waitIdle(q);
  assert.equal(sent.length, 51);
  assert.deepEqual(sent, rows.map((row) => row.text + '.wav'));
  assert.equal(q.stats.done, 51);
  assert.equal(q.stats.recovered, 51);
  assert.equal(q.backlog(), 0);
  assert.equal(store.rows().length, 51);
  assert.equal(store.rows().every((row) => row.status === 'sent'), true);
  assert.equal(store.snapshots().every((ids) => ids.length === 51), true, '每一份快照都不许丢尾部');
});

test('队列：重复恢复不提前拉下一批，新语音按到达顺序排在尾部', async () => {
  const sent = [];
  const outbox = createVoiceOutbox({
    restoreBatch: 2,
    synthesize: async text => ({ path: text }),
    send: async (key, file) => { sent.push(file); return { message_id: 1 }; },
  });
  const rows = ['甲', '乙', '丙', '丁'].map(text => ({ id: text, key: 'group:1', text, status: 'queued' }));
  const first = outbox.restore(rows);
  assert.equal(first.deferred, 2);
  assert.equal(outbox.size(), 3);
  const repeated = outbox.restore(rows);
  assert.deepEqual([repeated.resume, repeated.deferred, repeated.skipped, repeated.total], [0, 0, 4, 4]);
  outbox.enqueue('group:1', ['戊']);
  await waitIdle(outbox);
  assert.deepEqual(sent, ['甲', '乙', '丙', '丁', '戊']);
});

test('队列：恢复按批入队，尾部留在快照里等下一批', async () => {
  const store = memoryStore();
  const q = createVoiceOutbox({
    synthesize: async () => ({ path: 'x.wav' }),
    send: async () => ({ message_id: 1 }),
    store,
    restoreBatch: 5
  });
  const rows = [];
  for (let index = 0; index < 12; index += 1) rows.push({ id: 'b-' + index, key: 'group:2', text: 'b' + index, status: 'queued', at: index });
  const plan = q.restore(rows, { canResume: () => true });
  assert.equal(plan.resume, 5);
  assert.equal(plan.deferred, 7);
  assert.equal(store.rows().length, 12);
  assert.equal(q.backlog(), 7);
  await waitIdle(q);
  assert.equal(q.size(), 0);
  assert.equal(q.backlog(), 0);
  assert.equal(q.stats.recovered, 12);
});

test('队列：跨批去重与统计账目对得上', async () => {
  const store = memoryStore();
  const sent = [];
  const q = createVoiceOutbox({
    synthesize: async (text) => ({ path: text + '.wav' }),
    send: async (key, file) => { sent.push(file); return { message_id: 1 }; },
    store
  });
  const rows = [];
  for (let index = 0; index < 51; index += 1) rows.push({ id: 'd-' + index, key: 'group:3', text: 'x' + index, status: 'queued', at: index });
  rows.push({ id: 'd-0', key: 'group:3', text: '重复', status: 'queued', at: 99 });
  rows.push({ id: 'd-sent', key: 'group:3', status: 'sent', at: 99 });
  const plan = q.restore(rows, { canResume: () => true });
  assert.equal(plan.total, 53);
  assert.equal(plan.skipped, 1);
  assert.equal(plan.dedupe, 1);
  assert.equal(plan.resume + plan.deferred + plan.dedupe + plan.dropped + plan.skipped, plan.total);
  await waitIdle(q);
  assert.equal(sent.length, 51);
  assert.deepEqual(sent, rows.slice(0, 51).map((row) => row.text + '.wav'));
  assert.equal(store.rows().length, 52);
  assert.equal(store.rows().filter((row) => row.id === 'd-0').length, 1);
});

test('队列：清空工作区时连未进批的尾部一起作废', async () => {
  const store = memoryStore();
  let release = null;
  const q = createVoiceOutbox({
    synthesize: () => new Promise((resolve) => { release = () => resolve({ path: 'x.wav' }); }),
    send: async () => ({ message_id: 1 }),
    store
  });
  const rows = [];
  for (let index = 0; index < 60; index += 1) rows.push({ id: 'c-' + index, key: 'group:4', text: 'c' + index, status: 'queued', at: index });
  q.restore(rows, { canResume: () => true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(q.backlog(), 10);
  assert.equal(q.clear('工作区已清空'), 59);
  if (release) release();
  await waitIdle(q);
  assert.equal(q.backlog(), 0);
  assert.equal(store.rows().length, 0);
});

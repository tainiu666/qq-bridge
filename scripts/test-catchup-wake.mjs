// 长任务（画图/看视频）期间新到的消息，回合结束后必须补看 —— 否则「干完活回来就看不到
// 下面的信息」。这套用例锁住四个不变式：
//   ① 本回合开始后新到、且没进过 prompt 的消息 → 回合结束排一次 catchup 唤醒；
//   ② 本回合开始后没有新消息 → 一条都不排（否则每轮结束都白烧一次模型）；
//   ③ 已经展示过的（modelSeenSeqs 有回执）不算漏看；
//   ④ mark_read 的 legacy 清空分支把「本回合没展示过」的消息一起清掉时，那批 seq
//      必须被保住（pendingCatchup），回合结束照样补看。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';

let passed = 0;
let failed = 0;
const cases = [];
function check(name, fn) { cases.push({ name, fn }); }

const h = await bridgeHarness();
h.setMode('reserved2');
h.cfg.socialV2.enabled = true;
h.socialV2.paused = false;
const st0 = h.getSocialV2State(KEY);
const server = h.startConsoleServer();
if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
const request = (route, { body, token = st0.agentToken, key = KEY } = {}) => new Promise((resolve, reject) => {
  const headers = { 'x-console-token': 'fixture-console-token' };
  if (token) headers['x-agent-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = http.request({
    hostname: '127.0.0.1',
    port: server.address().port,
    path: `/api/socialV2/${route}?key=${encodeURIComponent(key)}`,
    method: body === undefined ? 'GET' : 'POST',
    headers,
  }, (res) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => {
      try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
      catch (e) { reject(new Error(`bad json (${res.statusCode}): ${data.slice(0, 200)}`)); }
    });
  });
  req.on('error', reject);
  if (body !== undefined) req.write(JSON.stringify(body));
  req.end();
});

function reset(key = KEY) {
  const st = h.getSocialV2State(key);
  st.unread = [];
  st.pendingCatchup = undefined;
  st.pendingWakeReasons = [];
  st.pendingWakeReason = null;
  st.pendingWakeTrigger = null;
  if (st.pendingWakeTimer) { clearTimeout(st.pendingWakeTimer); st.pendingWakeTimer = null; }
  // 活跃模式：本文件验的是「补看」，不验沉睡前观察闸门（那个由 test-token-economy 覆盖）。
  st.wakeConfig = { mode: 'active', infinite: true };
  h.turnStartUnreadSeq.delete(key);
  return st;
}

// ① 期间来了消息 → 排一次补看
check('本回合期间新到未展示消息 → 回合结束排 catchup 唤醒', () => {
  const st = reset();
  h.appendSocialV2Message(KEY, { sender: '群友A', userId: '9', text: '第一句' });
  const startSeq = st.lastUnreadSeq;
  h.turnStartUnreadSeq.set(KEY, startSeq);
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: '你画完了吗' });
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: '看看这个' });
  const latest = st.lastUnreadSeq;
  const r = h.scheduleCatchupWakeV2(KEY);
  assert.ok(r, '应当返回补看信息');
  assert.equal(r.count, 2, `应补看 2 条，实际 ${r.count}`);
  assert.equal(r.seq, latest, '补看水位应是最新一条');
  assert.ok(st.pendingWakeTimer, '应当排上了唤醒定时器');
  assert.equal(st.pendingWakeReason, 'catchup', `唤醒原因应是 catchup，实际 ${st.pendingWakeReason}`);
  assert.equal(h.turnStartUnreadSeq.has(KEY), false, '水位快照用完必须删掉');
});

// ② 期间没新消息 → 不排
check('本回合期间没有新消息 → 不排补看（不能每轮都白烧一次模型）', () => {
  const st = reset();
  h.appendSocialV2Message(KEY, { sender: '群友A', userId: '9', text: '就这一句' });
  h.turnStartUnreadSeq.set(KEY, st.lastUnreadSeq);
  const r = h.scheduleCatchupWakeV2(KEY);
  assert.equal(r, null, '不该返回补看信息');
  assert.equal(st.pendingWakeTimer, null, '不该排唤醒定时器');
});

// ③ 已经展示过的消息不算「没看到」
check('已经在 prompt 里展示过的消息不算漏看', () => {
  const st = reset();
  h.appendSocialV2Message(KEY, { sender: '群友A', userId: '9', text: '旧话' });
  const startSeq = st.lastUnreadSeq;
  h.turnStartUnreadSeq.set(KEY, startSeq);
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: '新话' });
  st.modelSeenSeqs = new Set([st.lastUnreadSeq]);
  const r = h.scheduleCatchupWakeV2(KEY);
  assert.equal(r, null, '看过的不该再补');
});

// ④ mark_read 的 legacy 清空分支：保住没展示过的那批
check('mark_read 清空全部未读时，本回合没展示过的消息被保住', async () => {
  const st = reset();
  h.appendSocialV2Message(KEY, { sender: '群友A', userId: '9', text: '开始画图' });
  const startSeq = st.lastUnreadSeq;
  h.turnStartUnreadSeq.set(KEY, startSeq);
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: '画完没' });
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: '我等你' });
  const missed = st.lastUnreadSeq;
  const res = await request('mark-read', { body: { key: KEY } });
  assert.equal(res.status, 200, `mark-read 应成功，实际 ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  assert.equal(st.unread.length, 0, 'legacy 语义仍然清空 unread');
  assert.ok(st.pendingCatchup, '应保住待补看的 seq');
  assert.equal(JSON.stringify(st.pendingCatchup.seqs), JSON.stringify([startSeq + 1, missed]), `待补看 seq 应是本回合新到的那两条：actual=${JSON.stringify(st.pendingCatchup.seqs)} start=${startSeq} missed=${missed}`);
  const r = h.scheduleCatchupWakeV2(KEY);
  assert.ok(r, '清空后仍应补看');
  assert.equal(r.count, 2);
  assert.equal(st.pendingCatchup, undefined, '排完必须清掉 pendingCatchup');
});

// ⑤ 合并窗口内已有唤醒时不降级
check('已有待发送的 @ 唤醒时，catchup 不降级它', () => {
  const st = reset();
  h.appendSocialV2Message(KEY, { sender: '群友A', userId: '9', text: 'a' });
  h.turnStartUnreadSeq.set(KEY, st.lastUnreadSeq);
  h.appendSocialV2Message(KEY, { sender: '群友B', userId: '10', text: 'b' });
  st.pendingWakeReason = 'atMention';
  st.pendingWakeTrigger = { seq: st.lastUnreadSeq };
  st.pendingWakeTimer = setTimeout(() => {}, 60000);
  const r = h.scheduleCatchupWakeV2(KEY);
  assert.ok(r, '仍应识别到漏看');
  assert.equal(st.pendingWakeReason, 'atMention', 'catchup 优先级最低，不得降级已有的 @');
  clearTimeout(st.pendingWakeTimer);
  st.pendingWakeTimer = null;
});

for (const { name, fn } of cases) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    passed++;
  } catch (e) {
    console.log(`FAIL ${name} — ${e?.message ?? e}`);
    failed++;
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
try { server.close(); } catch {}
if (failed) process.exit(1);

// 离线回归：qq_mark_read 与沉睡前观察窗口状态机
// 覆盖：连续消息 / 等待完成 / 重复 mark_read / 跨重启状态 / 主人明确收尾 / catchup / 水位夹取。
// 只用合成数据与注入依赖，不下载源码、不连 QQ、不动线上状态。
import { registerHooks } from 'node:module';
import { existsSync as realExistsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../src');

// 本单工作区只带了部分源码：缺失的运行期依赖用最小等价桩顶替；完整仓库里文件存在时用真实实现。
const STUBS = new Map([
  ['chat-core.js', [
    'export function runChat(name, encode, baseline) { return baseline(); }',
    'export function historyPage(rows, limit, afterSeq, mine = false) {',
    '  if (!mine && afterSeq === null) return rows.slice(-limit);',
    '  const hits = [];',
    '  for (const [i, row] of rows.entries()) {',
    '    if (mine ? row.isSelf : Number.isSafeInteger(row.seq) && row.seq > afterSeq) hits.push(i);',
    '  }',
    '  return (mine ? hits.slice(-limit) : hits.slice(0, limit)).map((i) => rows[i]);',
    '}',
    'export function historyDetail(rows, id) {',
    '  return rows.find((m) => m && (String(m.seq) === String(id) || (m.messageId && String(m.messageId) === String(id)))) ?? null;',
    '}'
  ].join('\n')],
  ['context-replies.js', 'export function restoreReplyTasks(v) { return Array.isArray(v) ? v : []; }'],
  ['context-ledger.js', 'export function normalizeReplyTasks(v) { return Array.isArray(v) ? v : []; }'],
  ['forward.js', "export function sanitizeForwardId(v) { return typeof v === 'string' && v ? v : null; }"],
  ['group-history.js', 'export function unreadMessagesV2(st) { return [...(st.pendingCatchup || []), ...(st.unread || [])]; }'],
  ['group-send-policy.js', 'export function sendHistoryLimit() { return 100; }'],
  ['group-memory.js', [
    'export function emptyMemoryBucket() { return { items: [] }; }',
    'export function normalizeMemoryState(v) { const o = (v && v.memory) || {}; return { owner: o.owner ?? { items: [] }, guest: o.guest ?? { items: [] } }; }',
    'export function memoryBucketSnapshot(st, slot) { return (st.memory && st.memory[slot]) ?? { items: [] }; }'
  ].join('\n')]
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (context.parentURL && specifier.startsWith('.')) {
        const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:')) {
      const file = fileURLToPath(url);
      const base = path.basename(file);
      if (path.dirname(file) === srcDir && STUBS.has(base) && !realExistsSync(file)) {
        return { format: 'module', source: STUBS.get(base), shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  }
});

const gw = await import('../src/group-wake.js');
const { registerGroupHistoryRoutes } = await import('../src/console/group-history.js');
const { createGroupState } = await import('../src/group-state.js');

const KEY = 'group:10001';
const OWNER = '10000';
const T = 180000;

// ── 与冻结依赖契约一致的最小实现（用于把路线与真实 group-state 串起来） ──
function unreadMessagesV2(st) { return [...(st.pendingCatchup || []), ...(st.unread || [])]; }
function unreadCountV2(st) { return (st.unread || []).length + (st.pendingCatchup || []).length; }
function readThroughSeqV2(st, additional = []) {
  const seen = new Set(st.modelSeenSeqs || []);
  for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
  const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
  const confirmed = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
  let through = lastUnread;
  for (const m of unreadMessagesV2(st)) {
    const seq = m?.seq;
    if (Number.isSafeInteger(seq) && seq > confirmed && !seen.has(seq)) through = Math.min(through, seq - 1);
  }
  return Math.max(confirmed, through);
}
function noteModelMessagesV2(st, messages) {
  const unread = new Set(unreadMessagesV2(st).map((m) => m.seq));
  st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
  for (const msg of messages) {
    if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
  }
  return readThroughSeqV2(st);
}
function acknowledgeMessagesV2(st, throughSeq) {
  const before = unreadCountV2(st);
  if (throughSeq === null) {
    st.unread = []; st.pendingCatchup = []; st.lastReadThroughSeq = st.lastUnreadSeq;
  } else {
    st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
    st.pendingCatchup = (st.pendingCatchup || []).filter((m) => m.seq > throughSeq);
    st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
  }
  const acked = Number(st.lastReadThroughSeq || 0);
  if (acked > Number(st.maxDeliveredSeq || 0)) st.maxDeliveredSeq = acked;
  noteModelMessagesV2(st, []);
  return before - unreadCountV2(st);
}
function requestedReadThroughSeqV2(st, body, isAgent) {
  if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return isAgent ? readThroughSeqV2(st) : null;
  const seq = body.throughSeq;
  const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
  const ceiling = Math.min(max, st.lastUnreadSeq);
  if (Number.isSafeInteger(seq) && seq >= 0 && seq > ceiling && seq <= st.lastUnreadSeq) {
    const applied = Number.isSafeInteger(ceiling) && ceiling >= 0 ? ceiling : 0;
    st.readClampNote = { requested: seq, applied, kept: Math.max(0, seq - applied) };
    return applied;
  }
  if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
    const ceilingOk = Number.isSafeInteger(ceiling) && ceiling >= 0;
    const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数' + (ceilingOk ? '（当前安全水位 readThroughSeq=' + ceiling + '）' : ''));
    if (ceilingOk) error.readThroughSeq = ceiling;
    error.statusCode = 400;
    error.details = ceilingOk ? { readThroughSeq: ceiling, nextAction: { tool: 'qq_mark_read', args: { throughSeq: ceiling } } } : undefined;
    throw error;
  }
  return seq;
}

// ── 内存盘 + 真实 group-state（验证落盘/重启） ──
function createDisk() {
  const files = new Map();
  let writes = 0;
  const disk = {
    files,
    get writes() { return writes; },
    fs: {
      readFileSync(file) {
        if (!files.has(file)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
        return files.get(file);
      },
      statSync(file) {
        if (!files.has(file)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
        const text = files.get(file);
        return { size: Buffer.byteLength(text), mtimeMs: 1700000000000 };
      }
    },
    atomicWriteTextSynced(file, text) { writes += 1; files.set(file, text); return true; },
    snapshot() { return files.get('social-v2.json') ?? null; }
  };
  return disk;
}
function createContainer(disk, cfg) {
  const logs = [];
  const state = createGroupState({
    cfg, fs: disk.fs, SOCIAL_V2_FILE: 'social-v2.json',
    atomicWriteTextSynced: (f, t) => disk.atomicWriteTextSynced(f, t),
    rememberAgentToken() {}, log: (...a) => logs.push(a.join(' ')), shadow: false,
    canonicalV2Key: (k) => k, baseKeyOfConv: (k) => String(k).split('#')[0],
    configWakeConfigForV2: () => null, scheduleProactiveCheckV2() {}, setupSleepTimerV2() {},
    clearTimeout: (t) => clearTimeout(t)
  });
  state.loadSocialV2State();
  return { state, logs };
}
function makeCfg() {
  return { ownerQQ: OWNER, socialV2: { wake: { preSleepWaitMs: T }, wait: { minMs: 5000, maxMs: 600000 } } };
}
function createRoute(container, cfg) {
  const routes = new Map();
  const markReadCalledKeys = new Set();
  const on = (method, route, handler) => routes.set(method + ' ' + route, handler);
  const deps = {
    authorizeGroup: () => true,
    getSocialV2State: (key) => container.state.getSocialV2State(key),
    unreadMessagesV2, noteModelMessagesV2, readThroughSeqV2, requestedReadThroughSeqV2,
    acknowledgeMessagesV2,
    ownerSleepCommandV2: (st) => gw.ownerSleepCommand(st, cfg.ownerQQ),
    log: (...a) => container.logs.push(a.join(' ')),
    wakeReasonBase: gw.wakeReasonBase,
    isAgentCall: (req) => req.headers['x-agent-call'] !== undefined || (typeof req.headers['x-agent-token'] === 'string' && req.headers['x-agent-token'] !== ''),
    isSleepingConfigV2: gw.isSleepingConfig,
    preSleepWaitBlockedV2: (st) => gw.preSleepWaitBlocked(st, { socialV2Config: cfg, waitToolEnabled: true }),
    preSleepObservationMs: () => gw.preSleepObservationMs(cfg),
    saveSocialV2State: () => container.state.saveSocialV2State(),
    ensureWakeableV2: (st, opts) => container.state.ensureWakeableV2(st, opts),
    markReadCalledKeys, canonicalV2Key: (k) => k, unreadCountV2,
    computeWakeSafetyV2: (wc) => gw.computeWakeSafety(wc),
    normalizeConvKeyInput: (k) => k, resolveReplyInfo: async () => null
  };
  registerGroupHistoryRoutes(on, deps);
  const handler = routes.get('POST /api/socialV2/mark-read');
  async function callMarkRead({ body, agent = true, headers = {} }) {
    let sent = null;
    const req = { headers: agent ? { 'x-agent-token': 'tok', ...headers } : { ...headers } };
    try {
      await handler({ req, readBody: async () => body, sendJson: (obj, status = 200) => { sent = { status, body: obj }; } });
    } catch (error) {
      sent = { status: error.statusCode || 500, body: { ok: false, error: error.message, ...(error.details || {}) }, thrown: error };
    }
    return sent;
  }
  return { callMarkRead, markReadCalledKeys, routes };
}
function seedState(container, { now = Date.now(), unreadSeqs = [1, 2, 3], seenSeqs = unreadSeqs, lastReadSeq = 0, wakeReason = 'atMention@seq3', wakeConfig } = {}) {
  const st = container.state.getSocialV2State(KEY);
  const maxSeq = Math.max(0, ...unreadSeqs, ...seenSeqs);
  st.unread = unreadSeqs.map((seq) => ({ seq, userId: '20001', sender: '群友', text: '合成消息 ' + seq, isSelf: false }));
  st.pendingCatchup = [];
  st.recentMessages = unreadSeqs.map((seq) => ({ seq, userId: '20001', sender: '群友', text: '合成消息 ' + seq, isSelf: false }));
  st.lastUnreadSeq = maxSeq;
  st.lastReadThroughSeq = lastReadSeq;
  st.maxDeliveredSeq = lastReadSeq;
  st.modelSeenSeqs = new Set(seenSeqs);
  st.lastIncomingAt = now;
  st.preSleepWaitSatisfiedAt = 0;
  st.preSleepWaitObservedAt = 0;
  st.preSleepWaitAccumMs = 0;
  st.preSleepBlockAt = 0;
  st.readClampNote = undefined;
  st.lastWakeReason = wakeReason;
  st.wakeConfig = wakeConfig ?? {
    mode: 'diving', infinite: true, sleepUntil: null,
    triggers: { atMention: true, nameMention: true, question: true, poke: true, anyMessage: false, keywords: [], speakerIds: [], probability: 0 },
    batchWindowMs: 5000, lastWakeAt: 0, wakeCount: 0, noActionCount: 0,
    confirmedAt: now, confirmedBy: 'mark_read'
  };
  return st;
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error: error?.stack || String(error) }); }
}

await test('纯策略：墙钟不折抵、连续消息重置、完整等待前保持同一轮、已满足放行', () => {
  const st = { lastIncomingAt: 1000 };
  const p1 = gw.preSleepWaitPlan(st, { blocked: true, totalMs: T, now: 1000 + 60000, episodeStart: 0 });
  assert.equal(p1.blocked, true);
  assert.equal(p1.remainingMs, T);
  assert.equal(p1.suggested.timeoutMs, T, '等待工具只认整窗');
  assert.equal(p1.nextAction.tool, 'qq_wait_for_messages');
  assert.equal(p1.waitId, 'psw-1000');
  // 连续消息：lastIncomingAt 更新后倒计时重置
  const p2 = gw.preSleepWaitPlan({ lastIncomingAt: 1000 + 70000 }, { blocked: true, totalMs: T, now: 1000 + 80000, episodeStart: 1000 });
  assert.equal(p2.remainingMs, T);
  assert.equal(p2.episodeStart, 1000 + 70000);
  // 一整轮都没真正等待：不翻轮，remaining 不归零
  const p3 = gw.preSleepWaitPlan(st, { blocked: true, totalMs: T, now: 1000 + T + 5, episodeStart: 1000 });
  assert.equal(p3.rolled, false);
  assert.equal(p3.remainingMs, T);
  assert.equal(p3.episodeStart, 1000);
  // 已满足观察：放行，剩余 0，无 nextAction
  const done = gw.preSleepWaitPlan({ lastIncomingAt: 5000, preSleepWaitSatisfiedAt: 6000 }, { blocked: false, totalMs: T, now: 9000, episodeStart: 0 });
  assert.equal(done.blocked, false);
  assert.equal(done.remainingMs, 0);
  assert.equal(done.nextAction, null);
});

await test('过早 mark_read：返回稳定 needWait/nextAction/剩余时间/幂等信息，且不误清水位', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const st = seedState(c, { unreadSeqs: [1, 2, 3], seenSeqs: [1, 2, 3] });
  const first = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(first.status, 409);
  assert.equal(first.body.needWait, true);
  assert.equal(first.body.nextAction, 'qq_wait_for_messages');
  assert.deepEqual(first.body.nextActionArgs, { purpose: 'messages', timeoutMs: T });
  assert.equal(first.body.suggested.timeoutMs, T);
  assert.ok(first.body.preSleepWaitRemainingMs > 0 && first.body.preSleepWaitRemainingMs <= T);
  assert.equal(first.body.idempotent, true);
  assert.equal(first.body.alreadyBlocked, false);
  assert.equal(first.body.unreadCount, 3);
  assert.equal(first.body.readThroughSeq, 3);
  // 水位/未读/wakeConfig 均未被改动
  assert.equal(st.lastReadThroughSeq, 0);
  assert.equal(st.unread.length, 3);
  assert.equal(st.maxDeliveredSeq, 0);
  assert.equal(st.wakeConfig.confirmedAt, st.wakeConfig.confirmedAt);
  assert.equal(st.readClampNote, undefined);
  const writesAfterFirst = disk.writes;
  // 重复调用：幂等（同一 waitId、不再落盘）
  const second = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(second.status, 409);
  assert.equal(second.body.alreadyBlocked, true);
  assert.equal(second.body.waitId, first.body.waitId);
  assert.equal(second.body.blockedSince, first.body.blockedSince);
  assert.equal(second.body.preSleepWaitRemainingMs, T);
  assert.equal(disk.writes, writesAfterFirst, '重复 needWait 不应重复落盘');
  assert.equal(st.unread.length, 3);
  assert.equal(st.lastReadThroughSeq, 0);
});

await test('等待完成：观察满足后可一次清完未读并推进水位', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const now = Date.now();
  const st = seedState(c, { now: now - 1000, unreadSeqs: [1, 2, 3], seenSeqs: [1, 2, 3] });
  assert.equal((await r.callMarkRead({ body: { key: KEY } })).status, 409);
  st.preSleepWaitSatisfiedAt = now;
  const done = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(done.status, 200);
  assert.equal(done.body.ok, true);
  assert.equal(done.body.markedCount, 3);
  assert.equal(done.body.unreadCount, 0);
  assert.equal(done.body.readThroughSeq, 3);
  assert.equal(st.lastReadThroughSeq, 3);
  assert.equal(st.maxDeliveredSeq, 3);
  assert.equal(st.unread.length, 0);
  assert.equal(st.wakeConfig.confirmedBy, 'mark_read');
});

await test('连续消息：新消息重置观察并保留未读，观察完成后再清', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const st = seedState(c, { unreadSeqs: [1, 2, 3], seenSeqs: [1, 2, 3] });
  const first = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(first.status, 409);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const t2 = Date.now();
  st.lastIncomingAt = t2;
  st.unread.push({ seq: 4, userId: '20001', sender: '群友', text: '新消息 4', isSelf: false });
  st.recentMessages.push({ seq: 4, userId: '20001', sender: '群友', text: '新消息 4', isSelf: false });
  st.lastUnreadSeq = 4;
  st.modelSeenSeqs.add(4);
  const second = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(second.status, 409);
  assert.equal(second.body.unreadCount, 4);
  assert.equal(second.body.blockedSince, t2);
  assert.notEqual(second.body.waitId, first.body.waitId);
  assert.ok(second.body.preSleepWaitRemainingMs > T - 2000, '新消息应重置观察窗口');
  assert.equal(st.unread.length, 4);
  assert.equal(st.lastReadThroughSeq, 0);
  st.preSleepWaitObservedAt = Date.now();
  const done = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(done.status, 200);
  assert.equal(done.body.markedCount, 4);
  assert.equal(st.lastReadThroughSeq, 4);
  assert.equal(st.unread.length, 0);
});

await test('重复 mark_read：成功后再次调用幂等成功、不再落盘、不改配置', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const now = Date.now();
  const st = seedState(c, { now: now - 1000, unreadSeqs: [1, 2, 3], seenSeqs: [1, 2, 3] });
  st.preSleepWaitSatisfiedAt = now;
  const first = await r.callMarkRead({ body: { key: KEY, throughSeq: 3 } });
  assert.equal(first.status, 200);
  assert.equal(first.body.markedCount, 3);
  const confirmedAt = st.wakeConfig.confirmedAt;
  const writesAfter = disk.writes;
  const second = await r.callMarkRead({ body: { key: KEY, throughSeq: 3 } });
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.markedCount, 0);
  assert.equal(second.body.idempotent, true);
  assert.equal(second.body.noOp, true);
  assert.equal(st.lastReadThroughSeq, 3);
  assert.equal(st.wakeConfig.confirmedAt, confirmedAt);
  assert.equal(disk.writes, writesAfter, '幂等 no-op 不应落盘');
  const third = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(third.status, 200);
  assert.equal(third.body.idempotent, true);
});

await test('水位夹取：被挡时不移动水位，放行后只确认安全部分', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const st = seedState(c, { unreadSeqs: [1, 2, 3, 4, 5], seenSeqs: [1, 2, 3] });
  const blocked = await r.callMarkRead({ body: { key: KEY, throughSeq: 5 } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.readThroughSeq, 3);
  assert.deepEqual(blocked.body.readClamp, { requested: 5, applied: 3, kept: 2 });
  assert.equal(st.lastReadThroughSeq, 0);
  assert.equal(st.unread.length, 5);
  assert.equal(st.readClampNote, undefined);
  st.preSleepWaitSatisfiedAt = Date.now();
  const done = await r.callMarkRead({ body: { key: KEY, throughSeq: 5 } });
  assert.equal(done.status, 200);
  assert.equal(done.body.markedCount, 3);
  assert.deepEqual(done.body.readClamp, { requested: 5, applied: 3, kept: 2 });
  assert.equal(st.lastReadThroughSeq, 3);
  assert.equal(st.unread.length, 2);
  assert.equal(st.readClampNote, undefined);
  // 非法水位仍按原口径 400，并带回 readThroughSeq / nextAction
  const bad = await r.callMarkRead({ body: { key: KEY, throughSeq: 99 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.readThroughSeq, 3);
  assert.equal(bad.body.nextAction.tool, 'qq_mark_read');
});

await test('主人明确收尾与 catchup 回合仍跳过观察闸门', async () => {
  {
    const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
    const st = seedState(c, { unreadSeqs: [1, 2], seenSeqs: [1, 2] });
    st.recentMessages.push({ seq: 2, userId: OWNER, sender: '主人', text: '去睡吧', isSelf: false });
    const res = await r.callMarkRead({ body: { key: KEY } });
    assert.equal(res.status, 200);
    assert.equal(res.body.markedCount, 2);
    assert.equal(st.unread.length, 0);
  }
  {
    const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
    const st = seedState(c, { unreadSeqs: [1, 2], seenSeqs: [1, 2], wakeReason: 'catchup@seq2' });
    const res = await r.callMarkRead({ body: { key: KEY } });
    assert.equal(res.status, 200);
    assert.equal(res.body.markedCount, 2);
    assert.equal(st.unread.length, 0);
  }
});

await test('跨重启：等待完成与水位保持；阻塞轮次与观察状态跨重启幂等', async () => {
  // 1) 观察完成 → 标记已读 → 重启后不应重新报错/倒退
  const diskA = createDisk(); const cfg = makeCfg();
  const cA = createContainer(diskA, cfg); const rA = createRoute(cA, cfg);
  const now = Date.now();
  const stA = seedState(cA, { now: now - 1000, unreadSeqs: [1, 2, 3], seenSeqs: [1, 2, 3] });
  stA.preSleepWaitSatisfiedAt = now;
  assert.equal((await rA.callMarkRead({ body: { key: KEY } })).status, 200);
  assert.ok(diskA.snapshot(), '状态应已落盘');
  const cB = createContainer(diskA, cfg); // 同一个内存盘 = 重启
  const stB = cB.state.getSocialV2State(KEY);
  assert.equal(stB.lastReadThroughSeq, 3);
  assert.equal(stB.unread.length, 0);
  assert.equal(stB.preSleepWaitSatisfiedAt, now);
  assert.equal(stB.wakeConfig.confirmedBy, 'mark_read');
  const rB = createRoute(cB, cfg);
  const afterRestart = await rB.callMarkRead({ body: { key: KEY } });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.idempotent, true);
  assert.equal(afterRestart.body.markedCount, 0);
  assert.equal(stB.lastReadThroughSeq, 3);
  // 2) 重启后新消息到来：需要重新观察，且不可误清
  await new Promise((resolve) => setTimeout(resolve, 5));
  stB.lastIncomingAt = Date.now();
  stB.unread.push({ seq: 4, userId: '20001', sender: '群友', text: '重启后新消息', isSelf: false });
  stB.recentMessages.push({ seq: 4, userId: '20001', sender: '群友', text: '重启后新消息', isSelf: false });
  stB.lastUnreadSeq = 4;
  stB.modelSeenSeqs.add(4);
  const blockedAgain = await rB.callMarkRead({ body: { key: KEY } });
  assert.equal(blockedAgain.status, 409);
  assert.equal(stB.unread.length, 1);
  assert.equal(stB.lastReadThroughSeq, 3);
  stB.preSleepWaitObservedAt = Date.now();
  const resumed = await rB.callMarkRead({ body: { key: KEY } });
  assert.equal(resumed.status, 200);
  assert.equal(stB.lastReadThroughSeq, 4);
  assert.equal(stB.unread.length, 0);

  // 3) 阻塞轮次起点跨重启保留 → 重启后已标记过 read_start 的同一轮仍是 alreadyBlocked
  const diskC = createDisk();
  const cC = createContainer(diskC, cfg); const rC = createRoute(cC, cfg);
  seedState(cC, { unreadSeqs: [1, 2], seenSeqs: [1, 2] });
  const firstBlocked = await rC.callMarkRead({ body: { key: KEY } });
  assert.equal(firstBlocked.status, 409);
  const cD = createContainer(diskC, cfg);
  const stD = cD.state.getSocialV2State(KEY);
  assert.equal(stD.preSleepWaitAccumMs, firstBlocked.body.blockedSince);
  const rD = createRoute(cD, cfg);
  const writesBefore = diskC.writes;
  const secondBlocked = await rD.callMarkRead({ body: { key: KEY } });
  assert.equal(secondBlocked.status, 409);
  assert.equal(secondBlocked.body.alreadyBlocked, true);
  assert.equal(secondBlocked.body.waitId, firstBlocked.body.waitId);
  assert.equal(diskC.writes, writesBefore, '同一轮重复调用不应落盘');
  assert.equal(stD.unread.length, 2);
  assert.equal(stD.lastReadThroughSeq, 0);
});

await test('无未读时 mark_read 幂等成功：不撞闸门、不改 wakeConfig', async () => {
  const disk = createDisk(); const cfg = makeCfg(); const c = createContainer(disk, cfg); const r = createRoute(c, cfg);
  const st = seedState(c, { unreadSeqs: [], seenSeqs: [1], lastReadSeq: 1 });
  st.wakeConfig.confirmedBy = 'default';
  const before = JSON.stringify({ confirmedAt: st.wakeConfig.confirmedAt, confirmedBy: st.wakeConfig.confirmedBy });
  const res = await r.callMarkRead({ body: { key: KEY } });
  assert.equal(res.status, 200);
  assert.equal(res.body.idempotent, true);
  assert.equal(res.body.noOp, true);
  assert.equal(res.body.markedCount, 0);
  assert.equal(JSON.stringify({ confirmedAt: st.wakeConfig.confirmedAt, confirmedBy: st.wakeConfig.confirmedBy }), before);
  assert.equal(st.lastReadThroughSeq, 1);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (r.ok) process.stdout.write('PASS ' + r.name + '\n');
  else process.stdout.write('FAIL ' + r.name + '\n' + r.error + '\n');
}
process.stdout.write('\n' + (results.length - failed.length) + '/' + results.length + ' passed\n');
if (failed.length) process.exit(1);

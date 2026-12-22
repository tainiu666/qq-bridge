// 1b 回归测试：snapshot 去重按会话隔离 + 基线 append 失败不报成功且可重试。
//
// 独立 node 运行：node scripts/test-four-1b.mjs
// 只用内置库 + 冻结的 src/token-ledger.js / src/model-prices.js，合成数据离线执行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PRICE_TABLE } from '../src/model-prices.js';
import { createTokenLedger } from '../src/token-ledger.js';

let failed = 0;
function assert(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label}`); failed = 1; }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-token-1b-'));
const T0 = Date.parse('2026-03-07T12:00:00+08:00'); // 周六空闲时段，固定时间避免随运行时钟漂移
const usage = (inputTokens, outputTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens: 0 });
const evMsg = (seq, turn, step, u) => ({ seq, time: T0, type: 'assistant/message', data: { turn, step, usage: u } });
const snap = (asOfSeq, uncachedInputTokens) => ({ asOfSeq, values: { tokenUsage: { uncachedInputTokens } } });
const lineCount = (file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
};

try {
  // ── 1. snapshot 去重必须按会话隔离：别的会话同 seq 不能被当重放丢掉 ──────
  {
    const file = path.join(tmpDir, 'iso.jsonl');
    const ledger = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE, resolveKey: (sid) => `group:${sid}` });
    const wroteA = ledger.ingestEvent({ sessionId: 'sA', event: evMsg(100, 1, 1, usage(10)), at: T0 });
    assert(wroteA === true, '会话 A 的 seq=100 采样落账');

    const recordsB = [evMsg(100, 1, 1, usage(40)), evMsg(102, 1, 2, usage(5))];
    const firstB = ledger.ingestSnapshotRecords({ sessionId: 'sB', records: recordsB, at: T0 });
    assert(firstB === 2, `会话 B 的快照事件与 A 同 seq 也要入账（实得 ${firstB}）`);
    const convB = ledger.conversation('group:sB');
    const rowB = convB.turns.find((row) => row.turn === 1);
    assert(convB.buckets.cacheMiss === 45 && rowB?.buckets.cacheMiss === 45,
      `B 会话逐轮明细为 45（实得 ${rowB?.buckets.cacheMiss}）`);
    assert(ledger.summary().totals.buckets.cacheMiss === 55,
      `A+B 汇总为 55（实得 ${ledger.summary().totals.buckets.cacheMiss}）`);

    // 同会话重放同一批 snapshot 不能翻倍
    const replayB = ledger.ingestSnapshotRecords({ sessionId: 'sB', records: recordsB, at: T0 });
    assert(replayB === 0, `B 重放同批快照入账为 0（实得 ${replayB}）`);
    assert(ledger.summary().totals.buckets.cacheMiss === 55, '重放后汇总仍为 55');

    // 同会话重放旧 seq（同 turn/step 但更小 seq）不能把新数据改小
    const stale = ledger.ingestSnapshotRecords({ sessionId: 'sB', records: [evMsg(99, 1, 1, usage(1))], at: T0 });
    assert(stale === 0 && ledger.summary().totals.buckets.cacheMiss === 55,
      `旧 seq 快照不能覆盖新采样（入账 ${stale}，汇总 ${ledger.summary().totals.buckets.cacheMiss}）`);

    const reloaded = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE });
    assert(reloaded.summary().totals.buckets.cacheMiss === 55, '重载后 A+B 汇总仍为 55');
  }

  // ── 2. 基线 append 失败不能报成功，恢复后可用同一投影重试 ─────────────
  {
    const file = path.join(tmpDir, 'base-fail.jsonl');
    const logs = [];
    const ledger = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => 'group:1', log: (m) => logs.push(m) });
    const projection = snap(5, 300);
    const grounded = () => ({ sessionId: 's1', at: T0, projection, model: 'deepseek-flash' });
    const realAppend = fs.appendFileSync;
    let failAppend = true;
    fs.appendFileSync = function patchedAppend(...args) {
      if (failAppend) { const e = new Error('simulated disk full'); e.code = 'ENOSPC'; throw e; }
      return realAppend.apply(this, args);
    };
    try {
      const r1 = ledger.ingestBaseline(grounded());
      assert(r1 === false, `基线 append 失败时返回 false（实得 ${r1}）`);
      assert(logs.some((m) => String(m).includes('写入失败')), '写入失败有日志');
      assert(ledger.stats().baselines === 0, `失败后内存不落基线（实得 ${ledger.stats().baselines}）`);
      assert(ledger.hasSession('s1') === false, '失败后 hasSession 仍为 false');
      assert(ledger.summary().totals.buckets.cacheMiss === 0, '失败后汇总不含该基线');
      assert(lineCount(file) === 0, '失败后磁盘无基线行');

      failAppend = false;
      const r2 = ledger.ingestBaseline(grounded());
      assert(r2 === true, `恢复后同一投影重试返回 true（实得 ${r2}）`);
      assert(ledger.stats().baselines === 1 && ledger.summary().totals.buckets.cacheMiss === 300,
        '重试成功后内存基线与汇总为 300');
      const r3 = ledger.ingestBaseline(grounded());
      assert(r3 === false && lineCount(file) === 1, `相同基线再次摄入返回 false 且不追加行（实得 ${r3}/${lineCount(file)}）`);
    } finally {
      fs.appendFileSync = realAppend;
    }
    const reloaded = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => 'group:1' });
    assert(reloaded.stats().baselines === 1, '重载后基线存在');
    assert(reloaded.summary().totals.buckets.cacheMiss === 300,
      `重载后累计 token 为 300（实得 ${reloaded.summary().totals.buckets.cacheMiss}）`);
  }

  // ── 3. 重复基线补 key 分支的 append 失败同样不报成功且可重试 ──────────
  {
    const file = path.join(tmpDir, 'base-key.jsonl');
    let resolvedKey;
    const ledger = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE, resolveKey: () => resolvedKey });
    const grounded = () => ({ sessionId: 's1', at: T0, projection: snap(5, 300), model: 'deepseek-flash' });
    assert(ledger.ingestBaseline(grounded()) === true, '无 key 的首次基线落盘成功');
    resolvedKey = 'group:9';
    const realAppend = fs.appendFileSync;
    let failAppend = true;
    fs.appendFileSync = function patchedAppend(...args) {
      if (failAppend) throw new Error('simulated disk full');
      return realAppend.apply(this, args);
    };
    try {
      const r1 = ledger.ingestBaseline(grounded());
      assert(r1 === false, `补 key 的 append 失败返回 false（实得 ${r1}）`);
      assert(lineCount(file) === 1, '补 key 失败后磁盘仍只有原始 1 行');
      failAppend = false;
      const r2 = ledger.ingestBaseline(grounded());
      assert(r2 === true, `恢复后重试补 key 返回 true（实得 ${r2}）`);
    } finally {
      fs.appendFileSync = realAppend;
    }
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert(rows.length === 2 && rows[1].key === 'group:9', `重试后补 key 的基线行已落盘（行数 ${rows.length}）`);
    const reloaded = createTokenLedger({ file, priceTable: DEFAULT_PRICE_TABLE });
    assert(reloaded.stats().baselines === 1 && reloaded.summary().totals.buckets.cacheMiss === 300,
      '重载后基线与总量正确');
    assert(reloaded.summary().conversations.some((c) => c.key === 'group:9'), '重载后基线归属到新 key');
  }
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

if (failed) {
  console.error('\n❌ 1b 回归测试失败');
  process.exit(1);
}
console.log('\n🎉 1b 回归测试通过');

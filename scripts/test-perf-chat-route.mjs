// 离线回归：默认自动路由、显式模式、引用链阈值与 JS/原生同结果。
// 不联网、不读写真实服务，全部使用合成数据与手写最小 wasm 桩。
import assert from 'node:assert/strict';
import { chatCoreStatus, createChatCore, autoRoute, historyIndex, historyPage, historyDetail } from '../src/chat-core.js';
import { chatThread, denseReferenceChain, THREAD_NATIVE_LIMITS } from '../src/chat-threads.js';

// 手写最小 wasm 桩：chat_version()->1，reserve(i32)->1024，execute(i32)->0，导出 memory。
// execute 返回长度 0，因此原生路径产出 []，可据此判断是否真的加载并走了原生。
const i32 = (n) => { const out = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v); return out; };
const section = (id, payload) => [id, ...i32(payload.length), ...payload];
const entry = (name, kind, index) => [...i32(name.length), ...[...Buffer.from(name, 'utf8')], kind, ...i32(index)];
const body = (ops) => [...i32(ops.length + 1), 0x00, ...ops];
const typeSec = section(1, [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]);
const funcSec = section(3, [3, 0, 1, 1]);
const memSec = section(5, [1, 0, 1]);
const expSec = section(7, [4,
  ...entry('chat_version', 0, 0), ...entry('reserve', 0, 1),
  ...entry('execute', 0, 2), ...entry('memory', 2, 0)]);
const codeSec = section(10, [3,
  ...body([0x41, 1, 0x0b]),
  ...body([0x41, 0x80, 0x08, 0x0b]),
  ...body([0x41, 0x00, 0x0b])]);
const fakeWasm = () => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...typeSec, ...funcSec, ...memSec, ...expSec, ...codeSec]);
const missingLoad = () => { const e = new Error('missing'); e.code = 'ENOENT'; throw e; };

// 1. 自动路由策略：仅 threads + 提示走原生；其余与显式 js/native/shadow 语义不变。
assert.equal(autoRoute('keywords', true), 'js');
assert.equal(autoRoute('receipts', true), 'js');
assert.equal(autoRoute('context', true), 'js');
assert.equal(autoRoute('topics', true), 'js');
assert.equal(autoRoute('history', true), 'js');
assert.equal(autoRoute('threads', false), 'js');
assert.equal(autoRoute('threads', undefined), 'js');
assert.equal(autoRoute('threads', true), 'native');

const base = () => [7, 8];
assert.throws(() => new WebAssembly.Module(missingLoad()));
{
  // auto 模式必须真的加载 wasm：status.mode 保持 auto，长密链走到原生并计数。
  const core = createChatCore('auto', fakeWasm);
  assert.equal(core.status().mode, 'auto');
  // 非 threads 一律留在 JS，计入 js 而不是 fallback。
  for (const name of ['context', 'keywords', 'receipts', 'topics', 'history']) {
    assert.deepEqual(core.run(name, () => [1, 2], base), [7, 8], name + ' should stay on JS');
    assert.equal(core.status().operations[name].js, 1, name);
    assert.equal(core.status().operations[name].fallback, 0, name);
    assert.equal(core.status().operations[name].native, 0, name);
  }
  // 稀疏/短引用链（hint=false）计入 js；长密链（hint=true）走原生。
  assert.deepEqual(core.run('threads', () => [1, 2], base, false), [7, 8]);
  assert.deepEqual(core.run('threads', () => [1, 2], base, true), []);
  const t = core.status().operations.threads;
  assert.equal(t.js, 1);
  assert.equal(t.fallback, 0);
  assert.equal(t.native, 1);
  // 统计字段与显式模式一致，新增 js 与 fallback 分开。
  for (const name of ['context', 'threads', 'history', 'receipts', 'keywords', 'topics']) {
    assert.deepEqual(Object.keys(core.status().operations[name]).sort(), ['compared', 'fallback', 'js', 'mismatch', 'native']);
  }
}
{
  // auto 但 wasm 缺失：真正尝试加载后降级，reason=not-built，且计入 fallback 而非 js。
  const core = createChatCore('auto', missingLoad);
  assert.equal(core.status().mode, 'js');
  assert.equal(core.status().reason, 'not-built');
  assert.deepEqual(core.run('threads', () => [1, 2], base, true), [7, 8]);
  assert.deepEqual(core.status().operations.threads, { native: 0, fallback: 1, js: 0, compared: 0, mismatch: 0 });
  assert.deepEqual(core.run('keywords', () => [1, 2], base), [7, 8]);
  assert.equal(core.status().operations.keywords.js, 1);
  assert.equal(core.status().operations.keywords.fallback, 0);
}
{
  // 显式 native 始终走原生（忽略 hint）。
  const core = createChatCore('native', fakeWasm);
  assert.equal(core.status().mode, 'native');
  assert.deepEqual(core.run('keywords', () => [1, 2], base, false), []);
  assert.equal(core.status().operations.keywords.native, 1);
  assert.equal(core.status().operations.keywords.fallback, 0);
}
{
  // 显式 js 始终走 JS，不加载 wasm。
  let loaded = false;
  const core = createChatCore('js', () => { loaded = true; return fakeWasm(); });
  assert.equal(loaded, false);
  assert.equal(core.status().mode, 'js');
  assert.equal(core.status().reason, 'disabled');
  assert.deepEqual(core.run('threads', () => [1, 2], base, true), [7, 8]);
  assert.equal(core.status().operations.threads.fallback, 1);
  assert.equal(core.status().operations.threads.js, 0);
  assert.equal(core.status().operations.threads.native, 0);
}
{
  // 显式 shadow：同结果计数 compared，不同结果 mismatch 并降级；返回 JS 基线结果。
  const ok = createChatCore('shadow', fakeWasm);
  assert.equal(ok.status().mode, 'shadow');
  assert.deepEqual(ok.run('threads', () => [1, 2], () => []), []);
  assert.deepEqual(ok.status().operations.threads, { native: 0, fallback: 0, js: 0, compared: 1, mismatch: 0 });
  const bad = createChatCore('shadow', fakeWasm);
  assert.deepEqual(bad.run('threads', () => [1, 2], () => [5]), [5]);
  assert.deepEqual(bad.status().operations.threads, { native: 0, fallback: 0, js: 0, compared: 1, mismatch: 1 });
  assert.equal(bad.status().mode, 'js');
  assert.equal(bad.status().reason, 'mismatch');
}

// 2. 阈值边界核验：>=64 条且至少一半消息带有效引用。
assert.equal(THREAD_NATIVE_LIMITS.minItems, 64);
assert.equal(THREAD_NATIVE_LIMITS.minReferencedRatio, 0.5);
const chainTime = Date.parse('2026-01-01T00:00:00Z');
const makeRows = (count, linkFn, now = chainTime + 3600_000) => {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    const row = { seq: i, userId: 'u' + (i % 7), plain: '消息' + i, time: chainTime + i * 1000 };
    if (linkFn) Object.assign(row, linkFn(i));
    rows.push(row);
  }
  rows.now = now;
  return rows;
};
const triple = (i) => i <= 1 ? {} : { replyToSeq: i - 1, inReplyToSeq: i - 1, threadSeq: i - 1 };
const single = (i) => ({ replyToSeq: i === 1 ? 2 : i - 1 });
// 短链：63 条即使全引用也不走原生。
assert.equal(denseReferenceChain(makeRows(63, triple)), false, '63 items below minimum');
// 64 条边界：31 条引用 -> 稀疏 JS；32 条引用 -> 恰好一半走原生。
assert.equal(denseReferenceChain(makeRows(64, (i) => i <= 31 ? single(i) : {})), false, '31/64 referenced');
assert.equal(denseReferenceChain(makeRows(64, (i) => i <= 32 ? single(i) : {})), true, '32/64 referenced');
// 桥接上限 200 条：每条单引用（199/200 被引用）必须走原生。
assert.equal(denseReferenceChain(makeRows(200, single)), true, '200 single-reference chain');
// 200 条稀疏链（仅 10 条带引用）留在 JS。
assert.equal(denseReferenceChain(makeRows(200, (i) => i <= 10 ? single(i) : {})), false, '200 sparse chain');
// 200 条无引用留在 JS。
assert.equal(denseReferenceChain(makeRows(200, null)), false, '200 unlinked');
assert.equal(denseReferenceChain(makeRows(64, null)), false, '64 unlinked');
assert.equal(denseReferenceChain([]), false);
assert.equal(denseReferenceChain(null), false);

// Validate the actual route and the complete result, including the no-WASM fallback.
const denseRows = makeRows(200, single);
const sparseRows = makeRows(200, i => ({ userId: String(i) }));
const before = chatCoreStatus();
assert.deepEqual(chatThread(denseRows, 200, {now:denseRows.now}).relatedSeqs, denseRows.map(m => m.seq));
assert.deepEqual(chatThread(sparseRows, 150, {now:sparseRows.now}).relatedSeqs, [150]);
if (before.mode === 'auto') {
  const after = chatCoreStatus().operations.threads;
  assert.ok(after.native > before.operations.threads.native);
  assert.ok(after.js > before.operations.threads.js);
}

// 5. history 系列结果稳定。
const hrows = [{ seq: 1, messageId: '001' }, { seq: 2, messageId: '2' }, { seq: 1, messageId: '3' }];
assert.deepEqual(historyIndex(hrows, 2), 1);
assert.deepEqual(historyIndex(hrows, '2', false, 'messageId'), 1);
assert.deepEqual(historyPage(hrows, 2, 0), [hrows[0], hrows[1]]);
assert.deepEqual(historyDetail(hrows, '2'), hrows[1]);
console.log('test-perf-chat-route: all checks passed');

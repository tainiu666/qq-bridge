import { indexedHistoryBatch } from './history-batch-index.js';
import { readFileSync } from 'node:fs';

const operations = ['context', 'threads', 'history', 'receipts', 'keywords', 'topics'];
const maxWords = 262144;

export function createChatCore(mode, load) {
  const stats = Object.fromEntries(operations.map(name => [name, {
    native: 0, fallback: 0, js: 0, compared: 0, mismatch: 0
  }]));
  let core, reason;
  if (mode === 'native' || mode === 'shadow' || mode === 'auto') {
    try {
      const module = new WebAssembly.Module(load());
      if (WebAssembly.Module.imports(module).length) throw Error('Unexpected imports');
      core = new WebAssembly.Instance(module).exports;
      if (core.chat_version() !== 1) throw Error('Wrong ABI');
    } catch (error) {
      core = null;
      reason = error.code === 'ENOENT' ? 'not-built' : 'load-failed';
    }
  } else reason = 'disabled';

  // 自动路由：默认走 JS，只有调用方标记为长期高密度引用链的任务才走原生。
  function run(name, encode, baseline, nativePreferred = false) {
    const count = stats[name];
    let result;
    const useNative = mode === 'auto' ? autoRoute(name, nativePreferred) === 'native' : true;
    // 自动模式下有意留在 JS 的调用单独计入 js，不与异常降级的 fallback 混算。
    if (mode === 'auto' && !useNative) {
      count.js++;
      return baseline();
    }
    if (core) {
      try {
        const input = encode();
        if (input?.length && input.length <= maxWords) {
          const ptr = core.reserve(input.length);
          if (!ptr) throw Error('Invalid buffer');
          new Float64Array(core.memory.buffer, ptr, input.length).set(input);
          const length = core.execute(operations.indexOf(name) + 1);
          if (length > input.length) throw Error('Invalid length');
          // execute may grow memory, invalidating the input view.
          if (length >= 0) {
            const output = new Float64Array(core.memory.buffer, ptr, length);
            result = length === 1 ? [output[0]] : Array.from(output);
          }
        }
      } catch {
        core = null;
        reason = 'execution-failed';
      }
    }
    if (!result) {
      count.fallback++;
      return baseline();
    }
    if (mode === 'shadow') {
      const expected = baseline();
      count.compared++;
      if (result.length !== expected.length || result.some((n, i) => n !== expected[i])) {
        count.mismatch++;
        core = null;
        reason = 'mismatch';
      }
      return expected;
    }
    count.native++;
    return result;
  }

  return {
    run,
    status: () => ({ mode: core ? mode : 'js', reason, operations: structuredClone(stats) })
  };
}

export function autoRoute(name, nativePreferred) {
  return name === 'threads' && nativePreferred === true ? 'native' : 'js';
}

const chat = createChatCore(process.env.QQB_CHAT_CORE ?? 'auto',
  () => readFileSync(new URL('../native/chat-core/target/chat.wasm', import.meta.url)));
export const runChat = chat.run;
export const chatCoreStatus = chat.status;

// Message IDs must round-trip exactly. A formatted ID like "001" is not "1".
export function historyIndex(rows, id, last = false, field = 'seq') {
  const compare = field === 'seq' ? row => row && row.seq === id
    : row => String(row.messageId ?? '') === String(id);
  const [index] = runChat('history', () => {
    const numeric = Number(id);
    if (!Number.isSafeInteger(numeric) || numeric <= 0 || String(numeric) !== String(id) ||
        (field === 'seq' && typeof id !== 'number')) return null;
    const data = new Array(rows.length + 2);
    data[0] = last ? 1 : 0;
    data[1] = numeric;
    for (let i = 0; i < rows.length; i++) {
      if (field === 'seq') {
        const seq = rows[i]?.seq;
        data[i+2] = Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
      } else {
        const value = rows[i]?.messageId;
        const n = Number(value);
        data[i+2] = Number.isSafeInteger(n) && n > 0 && String(n) === String(value) ? n : 0;
      }
    }
    return data;
  }, () => [1 + (last ? rows.findLastIndex(compare) : rows.findIndex(compare))]);
  return index - 1;
}

export function historyPage(rows, limit, afterSeq, mine = false) {
  // The original tail page is already a contiguous slice, with no search required.
  if (!mine && afterSeq === null) return rows.slice(-limit);
  const positions = runChat('history', () => {
    const data = [mine ? 4 : 3, Math.trunc(limit), mine ? 0 : afterSeq];
    for (const row of rows) data.push(mine ? Number(!!row.isSelf)
      : Number.isSafeInteger(row.seq) && row.seq > 0 ? row.seq : 0);
    return data;
  }, () => {
    const hits = [];
    for (const [i, row] of rows.entries()) {
      if (mine ? row.isSelf : Number.isSafeInteger(row.seq) && row.seq > afterSeq) hits.push(i);
    }
    return mine ? hits.slice(-limit) : hits.slice(0, limit);
  });
  return positions.map(i => rows[i]);
}

export function historyDetail(rows, id) {
  // Preserve row order when a sequence and a QQ message ID collide.
  const [position] = runChat('history', () => {
    const needle = Number(id);
    if (!Number.isSafeInteger(needle) || needle <= 0 || String(needle) !== id) return null;
    const data = [0, needle];
    for (const row of rows) {
      for (const value of [row?.seq, row?.messageId]) {
        const n = Number(value);
        data.push(Number.isSafeInteger(n) && n > 0 && String(n) === String(value) ? n : 0);
      }
    }
    return data;
  }, () => {
    const i = rows.findIndex(m => m && (String(m.seq) === id || (m.messageId && String(m.messageId) === id)));
    return [i < 0 ? 0 : i * 2 + (String(rows[i].seq) === id ? 1 : 2)];
  });
  return position ? rows[Math.floor((position - 1) / 2)] : undefined;
}

export function historyBatch(rows, queries) {
  return runChat('history', () => {
    if (!queries.every(n => Number.isSafeInteger(n) && n > 0)) return null;
    const data = [2, queries.length, ...queries];
    for (const m of rows) data.push(Number.isSafeInteger(m?.seq) && m.seq > 0 ? m.seq : 0);
    return data;
  }, () => indexedHistoryBatch(rows, queries));
}

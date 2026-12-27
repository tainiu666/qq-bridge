const STAGE_ORDER = ['incoming', 'wake', 'dispatched', 'submit', 'confirmed'];
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 2000;

export const CHAT_LATENCY_STAGES = Object.freeze([...STAGE_ORDER]);

function kindOf(key) {
  if (typeof key !== 'string') return null;
  if (key === 'group' || key.startsWith('group:')) return 'group';
  if (key === 'private' || key.startsWith('private:')) return 'private';
  return null;
}

function stat(values) {
  if (!values.length) return { p50: null, p90: null, samples: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
  return { p50: at(50), p90: at(90), samples: sorted.length };
}

const has = (times, stage) => Object.prototype.hasOwnProperty.call(times, stage);

// 纯内存有界聚合：键只用于内部归并，summary 永不输出标识、序号或正文。
export function createChatLatency({ now = Date.now, ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const capacity = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.max(1, Math.floor(maxEntries)) : DEFAULT_MAX_ENTRIES;
  const entries = new Map();

  function prune(at) {
    for (const [id, entry] of entries) {
      if (at - entry.touched <= ttl) break;
      entries.delete(id);
    }
  }

  function mark(key, seq, stage) {
    const kind = kindOf(key);
    if (!kind || !STAGE_ORDER.includes(stage)) return false;
    if ((typeof seq !== 'string' && typeof seq !== 'number') || seq === '') return false;
    const at = Number(now());
    if (!Number.isFinite(at)) return false;
    prune(at);
    const id = `${kind}\u0000${typeof seq}:${String(seq)}\u0000${key}`;
    let entry = entries.get(id);
    if (entry?.locked) return false;
    if (!entry) {
      while (entries.size >= capacity) entries.delete(entries.keys().next().value);
      entry = { kind, times: Object.create(null), touched: at, locked: false };
      entries.set(id, entry);
    }
    if (has(entry.times, stage)) return false;
    entry.touched = at;
    entries.delete(id);
    entries.set(id, entry); // 重复标记保留首次时间
    entry.times[stage] = at;
    if (stage === 'confirmed') entry.locked = true; // 首个 confirmed 后冻结该条
    return true;
  }

  function summary() {
    const at = Number(now());
    if (Number.isFinite(at)) prune(at);
    const samples = {
      group: Object.fromEntries(STAGE_ORDER.map(s => [s, []])),
      private: Object.fromEntries(STAGE_ORDER.map(s => [s, []])),
    };
    const totals = { group: [], private: [] };
    for (const entry of entries.values()) {
      const { kind, times } = entry;
      for (let i = 0; i < STAGE_ORDER.length; i++) {
        const stage = STAGE_ORDER[i];
        if (!has(times, stage)) continue;
        if (i === 0) { samples[kind].incoming.push(0); continue; }
        const prev = STAGE_ORDER[i - 1];
        if (!has(times, prev)) continue; // 缺上一阶段则不计算该阶段耗时
        samples[kind][stage].push(Math.max(0, times[stage] - times[prev]));
      }
      if (has(times, 'incoming') && has(times, 'confirmed')) {
        totals[kind].push(Math.max(0, times.confirmed - times.incoming));
      }
    }
    const result = {};
    for (const kind of ['group', 'private']) {
      result[kind] = {
        stages: Object.fromEntries(STAGE_ORDER.map(s => [s, stat(samples[kind][s])])),
        total: stat(totals[kind]),
      };
    }
    return result;
  }

  return { mark, summary };
}

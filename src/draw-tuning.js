// 本机 LoRA 权重调参记录与保守推荐。零依赖、不联网、不保存提示词原文。
import * as fs from 'node:fs';
import * as path from 'node:path';

export const MAX_TUNING_ENTRIES = 500;
export const DEFAULT_TUNING_WEIGHT = 0.8;

const LOCK_TIMEOUT_MS = 8000;
const LOCK_STALE_MS = 20000;
const WEAK_SAMPLES = 3;
const MIN_SAFE_WEIGHT = 0.1;
const MAX_SAFE_WEIGHT = 1.0;
const MAX_DOWN_STEP = 0.4;
const MAX_UP_STEP = 0.2;
const SHRINK_K = 2;
const CHANGE_MARGIN = 0.06;
const VERDICT_VALUE = { PASS: 1, WARN: 0.72, NEED_EYES: 0.45, UNKNOWN: 0.4, FAIL: 0 };

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round3 = n => Math.round(n * 1000) / 1000;
const asText = (v, max) => (typeof v === 'string' || typeof v === 'number')
  ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '';
const normKey = (v, max) => asText(v, max).toLowerCase();

function asNumber(v) {
  if (v == null || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Both legacy lora:name:weight prefixes and name:weight strings yield text.
export function normalizeLoraWeight(value) {
  return typeof value === 'string' && value.trim() && Number.isFinite(Number(value))
    ? Number(value) : value;
}

function sanitizeEntry(raw, strict = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new TypeError('entry 必须是对象');
    return null;
  }
  const weight = asNumber(raw.weight);
  if (weight == null || weight < 0 || weight > 2) {
    if (strict) throw new RangeError('entry.weight 必须是 0–2 的有限数字');
    return null;
  }
  const score = asNumber(raw.score);
  const aesthetic = asNumber(raw.aesthetic);
  const semantic = asNumber(raw.semantic);
  let seed = null;
  if (typeof raw.seed === 'number' && Number.isFinite(raw.seed)) seed = raw.seed;
  else if (typeof raw.seed === 'string' && raw.seed.trim()) seed = raw.seed.trim().slice(0, 64);
  const verdict = asText(raw.verdict, 20).toUpperCase() || null;
  return {
    base: asText(raw.base, 120), ckpt: asText(raw.ckpt, 120),
    lora: asText(raw.lora, 160), style: asText(raw.style, 80),
    weight: round3(weight), seed, verdict,
    score: score == null ? null : round3(clamp(score, 0, 100)),
    aesthetic: aesthetic == null ? null : round3(Math.max(0, aesthetic)),
    semantic: semantic == null ? null : round3(Math.max(0, semantic)),
    liked: typeof raw.liked === 'boolean' ? raw.liked : null,
  };
}

function resolveFile(file) {
  if (typeof file !== 'string' || !file.trim()) throw new TypeError('file 必须是非空路径');
  return path.resolve(file);
}

function corruptError(file) {
  const err = new Error('调参数据文件损坏，已拒绝覆盖：' + file);
  err.code = 'TUNING_CORRUPT';
  return err;
}

function readStore(file, strict) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    if (strict) throw corruptError(file);
    return [];
  }
  const rows = Array.isArray(data) ? data : data && Array.isArray(data.entries) ? data.entries : null;
  if (!rows) {
    if (strict) throw corruptError(file);
    return [];
  }
  const entries = [];
  for (const row of rows) {
    const entry = sanitizeEntry(row);
    if (entry) entries.push(entry);
  }
  return entries.slice(-MAX_TUNING_ENTRIES);
}

export function readTuning(file) {
  let target;
  try { target = resolveFile(file); } catch { return []; }
  try { return readStore(target, false); } catch { return []; }
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function acquireLock(lockPath) {
  const started = Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { fs.closeSync(fd); }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { fs.unlinkSync(lockPath); } catch { /* 已被回收就忽略 */ }
      };
    } catch (error) {
      // Windows can temporarily deny CREATE_NEW while another writer's
      // deleted lock is still closing. Never consider that a stale lock.
      if (process.platform === 'win32' && error?.syscall === 'open' &&
          ['EPERM','EACCES','EBUSY'].includes(error.code) && Date.now()-started < 500) {
        sleepSync(10);
        continue;
      }
      if (!error || error.code !== 'EEXIST') throw error;
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        const err = new Error('调参文件正被其他进程写入，等待锁超时：' + lockPath);
        err.code = 'TUNING_LOCK_TIMEOUT';
        throw err;
      }
      let stale = false;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) stale = true;
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* 别人先回收了 */ }
      }
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
}

function writeStore(file, rows) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify(rows), 'utf8');
    // 写锁仍在手中。短暂占用时只重试替换，不再追加记录，也不先删除旧文件。
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (error) {
        const busy = error?.code === 'EBUSY' ||
          (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code));
        if (!busy || attempt >= 5) throw error;
        sleepSync(10 * 2 ** attempt);
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖原因 */ }
    throw error;
  }
}

export function recordTuning(file, entry) {
  const target = resolveFile(file);
  const clean = sanitizeEntry(entry, true);
  const release = acquireLock(target + '.lock');
  try {
    const rows = readStore(target, true);
    rows.push(clean);
    const bounded = rows.slice(-MAX_TUNING_ENTRIES);
    writeStore(target, bounded);
    return bounded.map(row => ({ ...row }));
  } finally {
    release();
  }
}

function readScore(value) {
  const n = asNumber(value); if (n == null) return null;
  const v = clamp(n, 0, 100);
  return v <= 1 ? v : v / 100;
}

function readUnit(value) {
  const n = asNumber(value);
  if (n == null) return null;
  const v = Math.max(0, n);
  if (v <= 1) return v;
  if (v <= 10) return v / 10;
  return Math.min(1, v / 100);
}

function entryOutcome(entry) {
  const verdict = entry.verdict || '';
  const vv = Object.prototype.hasOwnProperty.call(VERDICT_VALUE, verdict) ? VERDICT_VALUE[verdict] : null;
  const parts = [];
  if (vv != null) parts.push([0.4, vv]);
  const score = readScore(entry.score);
  if (score != null) parts.push([0.2, score]);
  const aesthetic = readUnit(entry.aesthetic);
  if (aesthetic != null) parts.push([0.25, aesthetic]);
  const semantic = readUnit(entry.semantic);
  if (semantic != null) parts.push([0.15, semantic]);
  let metric = 0.5;
  if (parts.length) {
    const total = parts.reduce((sum, [w]) => sum + w, 0);
    metric = parts.reduce((sum, [w, v]) => sum + w * v, 0) / total;
  }
  const failed = verdict === 'FAIL';
  if (failed) metric = Math.min(metric, 0.08);
  const explicit = entry.liked === true ? 1 : entry.liked === false ? 0 : null;
  let outcome = metric;
  if (explicit === 1) {
    outcome = 0.78 + 0.22 * metric;
    if (failed) outcome = Math.min(outcome, 0.4);
  } else if (explicit === 0) {
    outcome = 0.22 * metric;
    if (failed) outcome = Math.min(outcome, 0.05);
  } else if (failed) {
    outcome = Math.min(outcome, 0.1);
  }
  return { outcome, evidence: explicit == null ? 1 : 3, explicit, failed };
}

function groupScore(group) {
  const shrunk = (0.5 * SHRINK_K + group.sum) / (SHRINK_K + group.ev);
  const failRate = group.fails / group.n;
  const explicitTotal = group.up + group.down;
  const downRate = explicitTotal ? group.down / explicitTotal : 0;
  return shrunk - 0.2 * failRate - 0.12 * downRate;
}

/**
 * 按历史记录给出保守权重。上下文（base/ckpt/lora/style）严格隔离；
 * 证据弱、无已见安全候选或提升不明显时保持 defaultWeight。
 */
export function recommendTuning(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawDefault = opts.defaultWeight;
  const defaultNum = typeof rawDefault === 'boolean' ? null : asNumber(rawDefault);
  const prior = round3(clamp(defaultNum == null ? DEFAULT_TUNING_WEIGHT : defaultNum, 0, 2));
  const ctx = {
    base: normKey(opts.base, 120), ckpt: normKey(opts.ckpt, 120),
    lora: normKey(opts.lora, 160), style: normKey(opts.style, 80),
  };
  const history = Array.isArray(opts.history) ? opts.history : [];
  const matched = [];
  for (const raw of history) {
    const entry = sanitizeEntry(raw);
    if (!entry) continue;
    if (normKey(entry.base, 120) !== ctx.base || normKey(entry.ckpt, 120) !== ctx.ckpt ||
        normKey(entry.lora, 160) !== ctx.lora || normKey(entry.style, 80) !== ctx.style) continue;
    matched.push(entry);
  }
  const n = matched.length;
  if (!n) {
    return { weight: prior, confidence: 0, samples: 0, reasons: [`无匹配的同角色/底模/风格记录，保持默认权重 ${prior}`] };
  }
  const groups = new Map();
  let explicitTotal = 0;
  let up = 0;
  let down = 0;
  let fails = 0;
  for (const entry of matched) {
    let group = groups.get(entry.weight);
    if (!group) { group = { weight: entry.weight, n: 0, sum: 0, ev: 0, up: 0, down: 0, fails: 0, safe: 0 }; groups.set(entry.weight, group); }
    const o = entryOutcome(entry);
    group.n += 1;
    group.sum += o.outcome * o.evidence;
    group.ev += o.evidence;
    if (o.failed) { group.fails += 1; fails += 1; }
    if (entry.liked === true) { group.up += 1; up += 1; explicitTotal += 1; }
    if (entry.liked === false) { group.down += 1; down += 1; explicitTotal += 1; }
    if (!o.failed && entry.liked !== false) group.safe += 1;
  }
  const effective = n + 0.5 * explicitTotal;
  const confidence = round3(Math.min(0.95, effective / (effective + 3)));
  const reasons = [`匹配同角色/底模/风格记录 ${n} 条（显式好评 ${up}、差评 ${down}、失败 ${fails}）`];
  if (explicitTotal) reasons.push('显式反馈已加权优先计入');
  if (fails) reasons.push('失败样本已降权惩罚');
  if (n < WEAK_SAMPLES) {
    reasons.push(`证据不足（少于 ${WEAK_SAMPLES} 条），保持默认权重 ${prior}`);
    return { weight: prior, confidence, samples: n, reasons };
  }
  const defaultGroup = groups.get(prior);
  const defaultScore = defaultGroup ? groupScore(defaultGroup) : 0.5;
  let best = null;
  for (const group of groups.values()) {
    if (group.weight === prior || group.safe === 0 || group.weight > MAX_SAFE_WEIGHT) continue;
    if (group.n < 2 && !(group.n >= 1 && group.up > 0)) continue;
    if (group.weight < prior && group.weight < Math.max(MIN_SAFE_WEIGHT, prior - MAX_DOWN_STEP)) continue;
    if (group.weight > prior && group.weight > prior + MAX_UP_STEP) continue;
    const adjusted = groupScore(group) - 0.08 * Math.abs(group.weight - prior);
    if (!best || adjusted > best.adjusted || (adjusted === best.adjusted && group.n > best.group.n)) {
      best = { group, adjusted };
    }
  }
  if (!best) {
    reasons.push(`没有更优的已见安全权重，保持默认权重 ${prior}`);
    return { weight: prior, confidence, samples: n, reasons };
  }
  if (best.adjusted < defaultScore + CHANGE_MARGIN) {
    reasons.push(`候选权重 ${best.group.weight} 评分 ${round3(best.adjusted)} 未明显超过默认 ${round3(defaultScore)}，保持默认权重 ${prior}`);
    return { weight: prior, confidence, samples: n, reasons };
  }
  reasons.push(`权重 ${best.group.weight} 收缩评分 ${round3(best.adjusted)}，高于默认 ${round3(defaultScore)}`);
  reasons.push(`保守调整 ${prior} → ${best.group.weight}（仅采用见过的安全权重，样本 ${best.group.n}）`);
  return { weight: best.group.weight, confidence, samples: n, reasons };
}

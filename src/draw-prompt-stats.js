// Derived prompt-feature statistics for local draws. Never stores prompt text.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_PROMPT_STATS = 1000;
const DIMENSION_LABELS = {
  subject: '主体', action: '动作/姿态', framing: '景别/机位', identity_wardrobe: '身份/服装',
  environment: '环境/背景', lighting: '光线/色彩', material_detail: '材质/细节', style: '画风/媒介',
};
const KNOWN_DIMS = Object.keys(DIMENSION_LABELS);
const SUCCESS = new Set(['PASS', 'WARN']);

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function read(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
  } catch { return []; }
}

function write(file, rows) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: rows }, null, 1), 'utf8');
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function withLock(file, fn) {
  const target = path.resolve(file);
  const lock = target + '.lock';
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const started = Date.now();
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { fs.closeSync(fd); }
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 20000) { fs.unlinkSync(lock); continue; }
      } catch (e) { if (e && e.code === 'ENOENT') continue; }
      if (Date.now() - started > 5000) throw new Error('提示词统计文件正被占用：' + lock);
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lock); } catch {} }
}

function clampNumber(v, lo, hi) {
  if (v == null || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
}

function sanitizeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const target = ['illustrious', 'qwen21', 'cloud'].includes(raw.target) ? raw.target : null;
  if (!target) return null;
  const verdict = String(raw.verdict || '').trim().toUpperCase();
  const dims = Array.isArray(raw.dimensions) ? [...new Set(raw.dimensions.filter(d => KNOWN_DIMS.includes(d)))] : [];
  const missing = Array.isArray(raw.missingKeys) ? [...new Set(raw.missingKeys.filter(d => KNOWN_DIMS.includes(d)))] : [];
  return {
    ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : Date.now(),
    target,
    style: typeof raw.style === 'string' ? raw.style.trim().slice(0, 80) : '',
    verdict: ['PASS', 'WARN', 'NEED_EYES', 'FAIL', 'UNKNOWN'].includes(verdict) ? verdict : 'UNKNOWN',
    score: clampNumber(raw.score, 0, 100),
    promptScore: clampNumber(raw.promptScore, 0, 100),
    tokenEstimate: clampNumber(raw.tokenEstimate, 0, 10000),
    dimensions: dims.slice(0, 8),
    missingKeys: missing.slice(0, 8),
  };
}

export function recordPromptStats(file, entry) {
  const row = sanitizeRow(entry);
  if (!row) return null;
  return withLock(file, () => {
    const rows = read(file);
    rows.push(row);
    const bounded = rows.slice(-MAX_PROMPT_STATS);
    write(file, bounded);
    return row;
  });
}

export function readPromptStats(file) {
  return read(file).map(sanitizeRow).filter(Boolean);
}

export function recommendPromptHints(file, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const target = opts.target || null;
  const rows = readPromptStats(file).filter(r => (!target || r.target === target) && ['PASS', 'WARN', 'NEED_EYES', 'FAIL'].includes(r.verdict));
  if (!rows.length) return { target, samples: 0, hints: [] };
  const hints = [];
  for (const dim of KNOWN_DIMS) {
    const present = rows.filter(r => r.dimensions.includes(dim));
    const absent = rows.filter(r => !r.dimensions.includes(dim));
    if (present.length < 2 || absent.length < 2) continue;
    const rate = list => list.filter(r => SUCCESS.has(r.verdict)).length / list.length;
    const p = rate(present);
    const a = rate(absent);
    if (p - a >= 0.15) {
      hints.push({
        dimension: dim, label: DIMENSION_LABELS[dim], presentRate: Math.round(p * 100),
        absentRate: Math.round(a * 100), samples: present.length + absent.length,
        text: '历史上提示词包含「' + DIMENSION_LABELS[dim] + '」时通过率 ' + Math.round(p * 100)
          + '%（' + present.length + ' 张），不含时 ' + Math.round(a * 100) + '%（' + absent.length + ' 张），建议补上该维度。',
      });
    }
  }
  return { target, samples: rows.length, hints: hints.slice(0, 4) };
}

export default { recordPromptStats, readPromptStats, recommendPromptHints };

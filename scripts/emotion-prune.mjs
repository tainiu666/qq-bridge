// 维护脚本：清掉情绪库里已经没有任何意义的旧行，顺手裁掉过期会话。
//
// 硬规矩（2026-11 修订）：
//   1) **分数以现存的 live score 为准**。strike 只是历史证据，绝不能拿 Σweight 重新算分，
//      更不能把已经原谅（score=0）的人从旧 strike 里「复活」。
//   2) **好感原样保留**，不因为 prune 被重算/清零。
//   3) 一行只有在「有效好感仍然有意义」或「有效记仇仍然有意义」时才保留；否则删行。
//   4) 删除行/裁剪会话时**不刷新 lastAt**，否则等于给记仇/好感续命。
//   5) 默认干跑；--apply 才会写，写之前备份为 emotion.json.bak-YYYYMMDD-HHMM，再原子替换。
//   6) 干跑日志不回显 strike 里的聊天原文。
//
// 可用参数（便于在隔离 fixture 里回归，不碰线上状态）：
//   node scripts/emotion-prune.mjs
//   node scripts/emotion-prune.mjs --file <emotion.json> --config <config.json>
//   node scripts/emotion-prune.mjs --file <emotion.json> --config <config.json> --apply
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decayedScore } from '../src/attitude.js';
import { BOND_KEYS, BOND_BASELINE, normalizeBond } from '../src/emotion/bonds.js';
import { decayedAffinity, normalizeEmotionConfig, normalizeEmotionStore } from '../src/emotion.js';

const SELF_FILE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF_FILE), '..');

// 与 listRelations / 唤醒提示词保持一致：好感绝对值 < 6 不展示，记仇 < 1 不算账。
const AFFINITY_RELEVANT = 6;
const GRUDGE_RELEVANT = 1;

function argValue(flag) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    if (arg.startsWith(flag + '=')) return arg.slice(flag.length + 1);
  }
  return '';
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readConfig(file) {
  try {
    if (!file || !fs.existsSync(file)) return {};
    return readJsonFile(file);
  } catch {
    // 配置缺失/坏掉时用默认值，别让维护脚本连纯数据清理都跑不了。
    return {};
  }
}

function backupStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

function makeBackup(file) {
  const base = file + '.bak-' + backupStamp(new Date());
  let candidate = base;
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = base + '-' + n;
    n += 1;
  }
  fs.copyFileSync(file, candidate);
  return candidate;
}

/**
 * 纯数据清理：只决定「留行/删行」和「裁会话」，不改 score、affinity、strikes、lastAt。
 * @returns {{droppedUsers:number, droppedConvs:number, retained:Array, usersBefore:number, convsBefore:number}}
 */
export function pruneEmotionStore(store, cfg, nowMs) {
  const c = cfg || normalizeEmotionConfig();
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const usersBefore = Object.keys(store?.users || {}).length;
  const convsBefore = Object.keys(store?.convs || {}).length;
  const retained = [];
  let droppedUsers = 0;

  for (const [key, entry] of Object.entries(store?.users || {})) {
    if (!entry || typeof entry !== 'object') {
      delete store.users[key];
      droppedUsers += 1;
      continue;
    }
    const affinity = decayedAffinity(entry.affinity, entry.lastAt, now, c.relationDecayDays);
    // 记仇用独立衰减钟；老记录没有 scoreAt 时回落到 lastAt。
    const scoreAt = entry.scoreAt ?? entry.lastAt;
    const grudge = decayedScore(entry.score, scoreAt, now, c.grudge.decayDays);
    const bond = entry.bond && normalizeBond(entry.bond, now);
    const meaningful = entry.episodes?.items?.length || bond && (bond.memories.length > 0 ||
      BOND_KEYS.some(k => Math.abs(bond[k] - BOND_BASELINE[k]) >= AFFINITY_RELEVANT));
    const keep = meaningful || Math.abs(affinity) >= AFFINITY_RELEVANT || grudge >= GRUDGE_RELEVANT;
    if (!keep) {
      delete store.users[key];
      droppedUsers += 1;
      continue;
    }
    retained.push({
      key,
      name: entry.name || '某个群友',
      userId: String(entry.userId || ''),
      affinity,
      grudge,
      score: entry.score,
      lastAt: entry.lastAt
    });
  }

  let droppedConvs = 0;
  const convKeys = Object.keys(store?.convs || {});
  if (convKeys.length > c.maxConvs) {
    convKeys.sort((a, b) => Number(store.convs?.[a]?.lastMessageAt || 0) - Number(store.convs?.[b]?.lastMessageAt || 0));
    for (const key of convKeys.slice(0, convKeys.length - c.maxConvs)) {
      delete store.convs[key];
      droppedConvs += 1;
    }
  }

  return { droppedUsers, droppedConvs, retained, usersBefore, convsBefore };
}

/** 干跑/写回共用的摘要；刻意只输出名字和 userId，不回显 strike 原文。 */
export function formatPruneReport(summary) {
  const lines = [];
  for (const row of summary.retained || []) {
    lines.push('· ' + row.name + '（' + row.userId + '）保留：有效记仇 ' + Number(row.grudge || 0).toFixed(1) +
      ' / 有效好感 ' + Number(row.affinity || 0).toFixed(1));
  }
  lines.push('合计：清出名单 ' + summary.droppedUsers + ' 人，会话裁剪 ' + summary.droppedConvs + ' 个');
  return lines.join('\n');
}

/**
 * 读文件 → 清理 →（可选）安全写回。
 * opts: { file, configFile, apply, nowMs }
 */
export function runEmotionPrune(opts = {}) {
  const file = path.resolve(opts.file || path.join(ROOT, 'state', 'emotion.json'));
  const configFile = path.resolve(opts.configFile || path.join(ROOT, 'config.json'));
  const apply = !!opts.apply;
  if (!fs.existsSync(file)) {
    return { skipped: true, file, reason: 'missing-file', wrote: false, changed: false };
  }
  const configRaw = readConfig(configFile);
  const cfg = normalizeEmotionConfig(configRaw?.socialV2?.emotion, configRaw?.socialV2?.attitude);
  const raw = readJsonFile(file);
  const store = normalizeEmotionStore(raw);
  const before = JSON.stringify(store);
  const summary = pruneEmotionStore(store, cfg, opts.nowMs);
  const changed = JSON.stringify(store) !== before;
  const result = { ...summary, file, configFile, apply, changed, wrote: false, backup: '' };

  if (!changed) return result;
  if (!apply) return result;

  // 先备份，再写临时文件，最后原子替换；任何一步失败都不会留下半截 JSON。
  const backup = makeBackup(file);
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 临时文件清理失败不掩盖原错误 */ }
    throw error;
  }
  result.wrote = true;
  result.backup = backup;
  return result;
}

function main() {
  const apply = process.argv.includes('--apply');
  const file = path.resolve(argValue('--file') || path.join(ROOT, 'state', 'emotion.json'));
  const configFile = path.resolve(argValue('--config') || path.join(ROOT, 'config.json'));
  const result = runEmotionPrune({ file, configFile, apply });

  if (result.skipped) {
    console.log('没有 ' + file + '：还没跑过带情绪的桥接，或者早就删了。没东西可清。');
    return;
  }

  console.log((apply ? '[apply] ' : '[dry-run] ') + '情绪库 ' + result.usersBefore + ' 人 / ' + result.convsBefore + ' 个会话');
  console.log(formatPruneReport(result));
  if (!result.changed) {
    console.log('没有任何变化，不写文件。');
    return;
  }
  if (!apply) {
    console.log('干跑结束。要写回加 --apply。');
    return;
  }
  console.log('已写回 ' + file + '（备份 ' + path.basename(result.backup) + '）');
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === SELF_FILE;
if (invokedDirectly) main();

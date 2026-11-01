// 看一眼线上情绪库现在会渲染成什么样（只读，不改任何文件）。
//
// 用法：node scripts/preview-emotion.mjs [会话key]
//   node scripts/preview-emotion.mjs group:780075412
// 不给 key 就列出所有有心情/记仇的会话。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeEmotion, emptyEmotionStore, formatEmotionPrompt,
  normalizeEmotionConfig, normalizeEmotionStore, snapshotOf
} from '../src/emotion.js';
import { describeAttitude, listAttitude } from '../src/attitude.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(root, 'state');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const cfgRaw = readJson(path.join(root, 'config.json'), {});
const cfg = normalizeEmotionConfig(cfgRaw?.socialV2?.emotion, cfgRaw?.socialV2?.attitude);
const store = fs.existsSync(path.join(STATE, 'emotion.json'))
  ? normalizeEmotionStore(readJson(path.join(STATE, 'emotion.json'), {}))
  : emptyEmotionStore();
const ownerQQ = String(cfgRaw?.ownerQQ ?? '');
const opts = { ownerQQ, ownerLabel: '管理员', nowMs: Date.now() };

const key = process.argv[2] || '';
if (!key) {
  const convs = Object.keys(store.convs || {});
  const users = [...new Set(Object.values(store.users || {}).map((u) => u.convKey))];
  const all = [...new Set([...convs, ...users])];
  console.log('有情绪记录的会话：' + (all.length || 0) + ' 个');
  for (const k of all) {
    const snap = snapshotOf(store, k, cfg, Date.now());
    const grudge = listAttitude(store, k, { cfg: cfg.grudge });
    console.log('- ' + k + ' ｜心情值 ' + snap.valence + ' 主导 ' + (snap.dominant || '-') + '｜记仇 ' + grudge.length + ' 人');
  }
  process.exit(0);
}

const prompt = formatEmotionPrompt(store, key, cfg, opts);
console.log('=== 进唤醒提示词的那一段（' + key + '） ===');
console.log(prompt || '(空：要么没数据，要么 socialV2.emotion.enabled=false)');
console.log('');
console.log('=== /心情 会回什么 ===');
console.log(describeEmotion(store, key, cfg, opts));
console.log('');
console.log('=== /脾气 会回什么 ===');
const listed = listAttitude(store, key, { cfg: cfg.grudge });
console.log(listed.length ? describeAttitude(listed) : '脾气名单是空的。');

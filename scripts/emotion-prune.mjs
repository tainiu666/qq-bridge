// 维护脚本：按「只记冲她来的」这条新规则重判情绪库里的历史记仇，顺手清掉过期的会话。
//
// 为什么需要它：emotion.js 接管记仇之后，strike 是 observe() 写进来的；
// 但更早那批 attitude.json 里的历史 strike 是旧规则记下的，迁移只搬了分数没搬证据。
// 这个脚本把每一笔重新过一遍词表，把「早就没人这么骂了」「词表改过之后不再算脏字」的误记清掉，
// 顺手把分数按「Σ weight」重算成规范值、把过期的人踢出名单。
//
// 关键：**不能用 targeting 去推翻历史 strike**。历史条目里带 via 的（via=addressed / via=name:欧鲸鲸）
// 说明当年就是冲她去的，拿现在的正则再判一次会有假阴性（比如「扣一下自己的骚逼」「滚你妈的」
// 单看文本认不出对象），照删就把真仇放跑了。所以 via 在 = 留；只有 via 缺失并且文本里
// 连脏字都不剩的才删。
//
// 默认是干跑：只打印，不动文件。要写回必须显式 --apply。
//   node scripts/emotion-prune.mjs            # 看看会删什么
//   node scripts/emotion-prune.mjs --apply    # 真写（自动备份 state/emotion.json.bak-*）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decayedScore, detectDisrespect, detectTargeting, DEFAULT_SELF_NAMES } from '../src/attitude.js';
import { normalizeEmotionConfig, normalizeEmotionStore } from '../src/emotion.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'state', 'emotion.json');
const APPLY = process.argv.includes('--apply');
const now = Date.now();

const cfg = normalizeEmotionConfig(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))?.socialV2?.emotion,
  JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))?.socialV2?.attitude
);

if (!fs.existsSync(FILE)) {
  console.log('没有 ' + FILE + '：还没跑过带情绪的桥接，或者早就删了。没东西可清。');
  process.exit(0);
}

const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const store = normalizeEmotionStore(raw);
const before = JSON.stringify(store);
const users = Object.entries(store.users || {});
console.log((APPLY ? '[apply] ' : '[dry-run] ') + '情绪库 ' + users.length + ' 人 / ' + Object.keys(store.convs || {}).length + ' 个会话');

let droppedStrikes = 0;
let droppedUsers = 0;
for (const [id, entry] of users) {
  const keep = [];
  for (const s of Array.isArray(entry.strikes) ? entry.strikes : []) {
    const text = String(s?.text ?? '');
    const t = detectTargeting(text, { selfNames: DEFAULT_SELF_NAMES });
    const d = detectDisrespect(text);
    const legacyConfirmed = Boolean(s?.via);
    const ok = d.weight > 0 && (legacyConfirmed || t.targeted);
    if (!ok) {
      droppedStrikes++;
      console.log('  ✗ 删 ' + entry.name + ' 「' + text.slice(0, 30) + '」via=' + (s?.via || t.via || 'none') + ' w=' + d.weight);
      continue;
    }
    keep.push({ ...s, weight: d.weight, hits: Array.isArray(d.hits) ? d.hits.slice(0, 4) : [] });
  }
  const score = Math.round(keep.reduce((a, s) => a + (Number(s.weight) || 0), 0) * 10) / 10;
  const live = decayedScore(score, entry.lastAt, now, cfg.grudge.decayDays);
  console.log('· ' + entry.name + ' ' + (entry.score ?? 0) + ' → ' + score + '（剩 ' + live.toFixed(1) + '，' + keep.length + ' 笔 / 原 ' + (entry.strikes || []).length + ' 笔）' + (live < 1 ? ' ⇒ 出名单' : ''));
  if (live < 1) { delete store.users[id]; droppedUsers++; continue; }
  entry.score = score;
  entry.strikes = keep;
}

// 会话上限：按最后说话时间留最新的那批，跟 observe() 里的裁剪规则一致。
const convKeys = Object.keys(store.convs || {});
if (convKeys.length > cfg.maxConvs) {
  convKeys.sort((a, b) => Number(store.convs[a]?.lastMessageAt || 0) - Number(store.convs[b]?.lastMessageAt || 0));
  for (const k of convKeys.slice(0, convKeys.length - cfg.maxConvs)) delete store.convs[k];
  console.log('· 会话裁剪 ' + convKeys.length + ' → ' + cfg.maxConvs);
}

console.log('合计：删 ' + droppedStrikes + ' 笔误记，清出名单 ' + droppedUsers + ' 人');

if (JSON.stringify(store) === before) {
  console.log('没有任何变化，不写文件。');
  process.exit(0);
}
if (!APPLY) {
  console.log('干跑结束。要写回加 --apply。');
  process.exit(0);
}
const backup = FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(FILE, backup);
fs.writeFileSync(FILE + '.tmp', JSON.stringify(store, null, 2));
fs.renameSync(FILE + '.tmp', FILE);
console.log('已写回 ' + FILE + '（备份 ' + path.basename(backup) + '）');

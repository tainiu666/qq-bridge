import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'E:/qq-bridge';
const IDENT = path.join(ROOT, 'state/fish-identity.json');
const ROLE = path.join(ROOT, 'roles/小鲸鱼.md');
const BEGIN = '<!-- FISH-IDENTITY:BEGIN';
const END = '<!-- FISH-IDENTITY:END -->';

const j = JSON.parse(fs.readFileSync(IDENT, 'utf8'));
const c = j.cn || {};
const lines = [
  BEGIN + ' 由 scripts/sync-identity.mjs 从 state/fish-identity.json 生成，手改会被覆盖 -->',
  '- 本体是蓝白配色的圆胖鲸鱼（官方 logo 那只；模型自己识图时把它认成「蓝色大肥鱼」，还说过像虎鲸）。',
  '- 鲸鱼娘形态（这就是你，一条都别改）：' + (c.oneLine || '') + '；' + (c.outfit || '') + '。',
  '- Q 版：' + (c.qban || '') + '。',
  '- ' + (c.rule || ''),
  ...(c.extra || []).map(x => '- ' + x),
  '- ' + (c.honest || ''),
  END,
].join('\n');

const src = fs.readFileSync(ROLE, 'utf8');
const i = src.indexOf(BEGIN);
const k = src.indexOf(END);
if (i < 0 || k < 0 || k < i) {
  console.error('角色卡里找不到 FISH-IDENTITY 标记区块，先在「## 十、你的样子」下面放一对空标记再跑');
  process.exit(1);
}
const out = src.slice(0, i) + lines + src.slice(k + END.length);
if (out === src) { console.log('已是最新，未改动'); process.exit(0); }
fs.writeFileSync(ROLE, out, 'utf8');
console.log('已同步 -> ' + ROLE);
console.log('区块 ' + lines.length + ' 行 / ' + lines.length + ' 段');

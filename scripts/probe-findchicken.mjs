// 找鸡干跑探针（不发 QQ，只验证「能不能找到那个人」）。
// 用法：node scripts/probe-findchicken.mjs [名字...]   —— 不给名字就跑内置样本。
import { findCoserAnywhere } from '../src/image-lookup.js';

const preset = ['水淼', 'cosplayer', 'Aqua_Cosplay'];
const names = process.argv.slice(2).length ? process.argv.slice(2) : preset;
const rows = [];
for (const name of names) {
  const t = Date.now();
  let r;
  try {
    r = await findCoserAnywhere(name, { budgetMs: 18000 });
  } catch (error) {
    rows.push({ name, ok: false, error: String(error?.message ?? error).slice(0, 120), ms: Date.now() - t });
    continue;
  }
  const b = r.best;
  rows.push({
    name,
    ok: Boolean(r.ok),
    ms: r.ms,
    confident: r.confident,
    matched: r.matched,
    score: b ? b.score : '-',
    source: b ? b.source : '-',
    verify: b ? b.verify || 'unknown' : '-',
    handle: b ? b.handle || '-' : '-',
    image: b ? String(b.image).slice(0, 100) : (r.error || '-'),
    why: b ? (b.why || []).slice(0, 4).join(' / ') : '-',
    attempts: (r.attempts || []).map((a) => a.source + (a.ok ? '✅' : '❌') + (a.error ? '(' + String(a.error).slice(0, 40) + ')' : '')).join(' → '),
    candidates: (r.candidates || []).length
  });
}
for (const x of rows) {
  console.log('──────────────────────────────────────');
  console.log('名字   : ' + x.name + '   ' + (x.ok ? '找到' : '没找到') + '   用时 ' + x.ms + 'ms');
  if (!x.ok) { console.log('原因   : ' + (x.error || x.image)); console.log('各腿   : ' + (x.attempts || '-')); continue; }
  console.log('候选数 : ' + x.candidates + '   分=' + x.score + '   来源=' + x.source + '   发布账号可核对=' + x.matched);
  console.log('账号   : ' + x.handle);
  console.log('图     : ' + x.image);
  console.log('依据   : ' + x.why);
  console.log('各腿   : ' + x.attempts);
}
const okCount = rows.filter((r) => r.ok).length;
const matched = rows.filter((r) => r.matched).length;
const med = rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)] || 0;
console.log('══════════════════════════════════════');
console.log('找到 ' + okCount + '/' + rows.length + '，发布账号可核对 ' + matched + '/' + rows.length + '，中位耗时 ' + med + 'ms');
process.exitCode = okCount === rows.length ? 0 : 1;

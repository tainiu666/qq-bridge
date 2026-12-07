// tool-audit-report.mjs — 汇总各域验收结果成一份总报告
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, '.dispatch-tmp/tool-audit');
const DOMAIN_NAMES = { A: '发送与互动', B: '读取/状态/唤醒', C: '记忆/黑话/外号/表情', D: '媒体/浏览/视频/识图/音色', E: '画图/素材/搜索' };
const inv = JSON.parse(fs.readFileSync(path.join(DIR, 'inventory.json'), 'utf8'));
const chain = JSON.parse(fs.readFileSync(path.join(DIR, 'chain-map.json'), 'utf8'));
const rows = [];
for (const d of ['A', 'B', 'C', 'D', 'E']) {
  const f = path.join(DIR, 'domain-' + d + '.json');
  if (!fs.existsSync(f)) continue;
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const r of j.results) rows.push({ domain: d, ...r });
}
const skipsFile = path.join(DIR, 'skips/domain-D.json');
if (fs.existsSync(skipsFile)) for (const r of JSON.parse(fs.readFileSync(skipsFile, 'utf8')).results) rows.push({ domain: 'D', ...r });
const seen = new Set();
const uniq = rows.filter((r) => (seen.has(r.tool) ? false : (seen.add(r.tool), true)));
const tally = {};
for (const r of uniq) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
const lines = [];
lines.push('# 大肥鱼全工具链路验收报告');
lines.push('');
lines.push('- 生成时间：' + new Date().toISOString());
lines.push('- 工具总数：' + Object.values(inv.servers).reduce((n, s) => n + (s.count || 0), 0) + '（snowluma ' + (inv.servers.snowluma?.count || 0) + ' / snowluma-host ' + (inv.servers['snowluma-host']?.count || 0) + ' / web-search ' + (inv.servers['web-search']?.count || 0) + ' / comfy ' + (inv.servers.comfy?.count || 0) + ' / refs ' + (inv.servers.refs?.count || 0) + '）');
lines.push('- 结论分布：' + Object.entries(tally).map(([k, v]) => k + ' ' + v).join(' / '));
lines.push('');
lines.push('## 逐工具结果');
lines.push('');
lines.push('| 域 | 工具 | 结论 | 证据 |');
lines.push('|---|---|---|---|');
for (const r of uniq.sort((a, b) => (a.domain + a.tool).localeCompare(b.domain + b.tool))) {
  const ev = String(r.detail || '').replace(/\|/g, '\\|').slice(0, 150);
  lines.push('| ' + r.domain + ' ' + (DOMAIN_NAMES[r.domain] || '') + ' | ' + r.tool + ' | ' + r.verdict + ' | ' + ev + ' |');
}
lines.push('');
lines.push('## 静态拆链（工具 → 桥接端点）');
lines.push('');
lines.push('- 解析到端点的 QQ 工具：' + Object.values(chain.map).filter((v) => v.endpoints.length).length);
lines.push('- 端点缺失（路由不存在）：' + (chain.withMissingRoutes.length ? JSON.stringify(chain.withMissingRoutes) : '0'));
lines.push('');
fs.writeFileSync(path.join(DIR, 'SUMMARY.md'), lines.join('\n'));
console.log('[report] ' + path.join(DIR, 'SUMMARY.md') + ' rows=' + uniq.length + ' ' + JSON.stringify(tally));

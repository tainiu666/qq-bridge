// tool-coverage.mjs — 汇总 82 条工具的最终覆盖状态（MCP 层 / 控制台层 / SKIP）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = path.join(ROOT, '.dispatch-tmp/tool-audit');
const inv = JSON.parse(fs.readFileSync(path.join(D, 'inventory.json'), 'utf8'));
const all = [];
for (const [s, v] of Object.entries(inv.servers)) for (const t of (v.tools || [])) all.push({ server: s, name: t.name });
const mcp = {};
for (const f of ['domain-A.json', 'domain-B.json', 'domain-C.json', 'domain-D.json', 'domain-E.json']) {
  const p = path.join(D, f);
  if (!fs.existsSync(p)) continue;
  for (const r of JSON.parse(fs.readFileSync(p, 'utf8')).results) mcp[r.tool] = { verdict: r.verdict, detail: String(r.detail || '').slice(0, 90) };
}
const skips = path.join(D, 'skips/domain-D.json');
if (fs.existsSync(skips)) for (const r of JSON.parse(fs.readFileSync(skips, 'utf8')).results) mcp[r.tool] ||= { verdict: 'SKIP', detail: r.detail };
const con = {};
const cp = path.join(D, 'console.json');
if (fs.existsSync(cp)) for (const r of JSON.parse(fs.readFileSync(cp, 'utf8')).rows) con[r.tool] = { verdict: r.verdict, sample: String(r.sample || '').slice(0, 80) };
const rows = all.map((t) => {
  const m = mcp[t.name] || { verdict: 'MISSING' };
  const c = con[t.name];
  let final = m.verdict;
  if (m.verdict === 'AUTH_GATED' && c && c.verdict === 'PASS') final = 'PASS_CONSOLE';
  else if (m.verdict === 'AUTH_GATED' && c && c.verdict === 'AGENT_ONLY') final = 'AGENT_ONLY';
  return { ...t, mcp: m.verdict, console: c ? c.verdict : '-', final, detail: m.detail };
});
const tally = {}; for (const r of rows) tally[r.final] = (tally[r.final] || 0) + 1;
console.log('[coverage] ' + JSON.stringify(tally));
for (const r of rows.filter((x) => x.final !== 'PASS' && x.final !== 'PASS_CONSOLE')) console.log('  ' + String(r.final).padEnd(13) + ' ' + r.name.padEnd(28) + r.detail.slice(0, 70));
fs.writeFileSync(path.join(D, 'coverage.json'), JSON.stringify({ tally, rows }, null, 2));

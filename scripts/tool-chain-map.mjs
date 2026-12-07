// tool-chain-map.mjs — 静态拆链：每个 MCP 工具 → 它调用的桥接端点 → 路由是否存在
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
const BRIDGE = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
const inv = JSON.parse(fs.readFileSync(path.join(ROOT, '.dispatch-tmp/tool-audit/inventory.json'), 'utf8'));
const names = [];
for (const v of Object.values(inv.servers)) for (const t of (v.tools || [])) names.push(t.name);

// 以 'qq_xxx' 注册行为锚点切段
const lines = MCP.split(/\r?\n/);
const segs = [];
let cur = null;
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^\s*'(qq_[a-z_]+)',\s*$/);
  if (m) { cur = { tool: m[1], from: i, body: [] }; segs.push(cur); continue; }
  if (cur) cur.body.push(lines[i]);
}
const routes = new Set([...BRIDGE.matchAll(/'\/api\/([A-Za-z0-9/_-]+)'/g)].map((m) => '/api/' + m[1]));
const map = {};
for (const s of segs) {
  const body = s.body.join('\n');
  const eps = [...new Set([...body.matchAll(/\/api\/([A-Za-z0-9\/_-]+)/g)].map((m) => '/api/' + m[1]))];
  map[s.tool] = { endpoints: eps, missing: eps.filter((e) => !routes.has(e)) };
}
const missingTools = names.filter((n) => n.startsWith('qq_') && !map[n]);
const out = { generatedAt: new Date().toISOString(), parsed: Object.keys(map).length, unparsed: missingTools, withMissingRoutes: Object.entries(map).filter(([, v]) => v.missing.length).map(([k, v]) => ({ tool: k, missing: v.missing })), map };
fs.writeFileSync(path.join(ROOT, '.dispatch-tmp/tool-audit/chain-map.json'), JSON.stringify(out, null, 2));
console.log('[chain] parsed ' + out.parsed + ' qq tools; unparsed=' + missingTools.length + '; broken routes=' + out.withMissingRoutes.length);
if (missingTools.length) console.log('  未解析: ' + missingTools.join(', '));
for (const b of out.withMissingRoutes) console.log('  缺路由: ' + b.tool + ' -> ' + b.missing.join(','));
const noEp = Object.entries(map).filter(([, v]) => v.endpoints.length === 0).map(([k]) => k);
if (noEp.length) console.log('  无端点(可能走 OneBot 直连/本地): ' + noEp.join(', '));

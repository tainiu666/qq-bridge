// tool-doc-check.mjs — 检查「工具说明书」自洽：参数无 describe、描述里提到的参数不在 schema、描述过短
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVERS = { snowluma: 'src/mcp-snowluma-safe.js', 'snowluma-host': 'src/mcp-host-server.js', 'web-search': 'src/mcp-web-search-safe.js', comfy: 'src/mcp-comfy.js', refs: 'src/mcp-refs.js' };
const rows = [];
for (const [server, script] of Object.entries(SERVERS)) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, script)], cwd: ROOT, stderr: 'ignore' });
  const client = new Client({ name: 'doccheck', version: '0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const t of tools) {
      const props = Object.entries(t.inputSchema?.properties || {});
      const noDesc = props.filter(([, v]) => !String(v?.description || '').trim()).map(([k]) => k);
      const desc = String(t.description || '');
      // 描述里用反引号或括号提到的 snake_case 名字，如果不在 props 里就可能是漂移
      const mentioned = [...new Set([...desc.matchAll(/[（(\[\s、,，]?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)[）)\]\s、,，]/g)].map((m) => m[1]))];
      const unknown = mentioned.filter((n) => !props.some(([k]) => k === n) && !['max_chars', 'base_kind'].includes(n));
      const short = desc.trim().length < 40;
      if (noDesc.length || unknown.length || short) rows.push({ server, tool: t.name, noDesc, unknown: unknown.slice(0, 8), shortDesc: short, descLen: desc.length });
    }
  } catch (e) { rows.push({ server, error: String(e?.message ?? e).slice(0, 120) }); }
  finally { try { await client.close(); } catch {} }
}
fs.writeFileSync(path.join(ROOT, '.dispatch-tmp/tool-audit/doc-check.json'), JSON.stringify(rows, null, 2));
console.log('[doccheck] ' + rows.length + ' issues');
for (const r of rows) console.log('  ' + (r.tool || r.server).padEnd(26) + (r.error ? 'ERR ' + r.error : 'noDesc=' + JSON.stringify(r.noDesc) + ' unknown=' + JSON.stringify(r.unknown) + (r.shortDesc ? ' short(' + r.descLen + ')' : '')));
process.exit(0);

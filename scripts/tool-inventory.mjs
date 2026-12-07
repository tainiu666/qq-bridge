// tool-inventory.mjs — 真正 stdio 拉起每个 MCP server，拉 tools/list 生成权威工具清单
// 用法: node scripts/tool-inventory.mjs [--out .dispatch-tmp/tool-audit/inventory.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const argv = process.argv.slice(2);
const i = argv.indexOf('--out');
const outPath = path.resolve(ROOT, i >= 0 ? argv[i + 1] : '.dispatch-tmp/tool-audit/inventory.json');

const SERVERS = [
  { serverName: 'snowluma', script: 'src/mcp-snowluma-safe.js' },
  { serverName: 'snowluma-host', script: 'src/mcp-host-server.js' },
  { serverName: 'web-search', script: 'src/mcp-web-search-safe.js' },
  { serverName: 'comfy', script: 'src/mcp-comfy.js' },
  { serverName: 'refs', script: 'src/mcp-refs.js' },
];

const result = { generatedAt: new Date().toISOString(), servers: {} };
for (const { serverName, script } of SERVERS) {
  const transport = new StdioClientTransport({ command: NODE, args: [path.join(ROOT, script)], cwd: ROOT, stderr: 'pipe' });
  const client = new Client({ name: 'inventory', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    result.servers[serverName] = { ok: true, script, count: tools.length, tools: tools.map((t) => {
      const schema = t.inputSchema || {};
      return {
        name: t.name,
        title: t.title || '',
        description: String(t.description || '').replace(/\s+/g, ' ').slice(0, 400),
        required: schema.required || [],
        props: Object.keys(schema.properties || {}),
      };
    }) };
  } catch (e) {
    result.servers[serverName] = { ok: false, script, error: String(e?.message ?? e) };
  } finally { try { await client.close(); } catch {} }
}
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
const total = Object.values(result.servers).reduce((n, s) => n + (s.count || 0), 0);
console.log('[inventory] ' + total + ' tools -> ' + outPath);
for (const [k, v] of Object.entries(result.servers)) console.log('  ' + k + ': ' + (v.ok ? v.count + ' tools' : 'FAIL ' + v.error));

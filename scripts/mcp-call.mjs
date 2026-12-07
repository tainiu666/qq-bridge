// mcp-call.mjs — 通用单次 MCP 工具调用（用于逐功能验收）
// 用法: node scripts/mcp-call.mjs --server snowluma --tool qq_get_prompt --args '{"key":"group:780075412"}' [--key group:xxx] [--timeout 60000]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const SERVERS = {
  snowluma: 'src/mcp-snowluma-safe.js',
  'snowluma-host': 'src/mcp-host-server.js',
  'web-search': 'src/mcp-web-search-safe.js',
  comfy: 'src/mcp-comfy.js',
  refs: 'src/mcp-refs.js',
};
const server = arg('--server', 'snowluma');
const tool = arg('--tool');
const args = JSON.parse(arg('--args', '{}'));
const key = arg('--key', '');
const timeout = Number(arg('--timeout', '60000'));
const script = SERVERS[server];
if (!script || !tool) { console.error('用法: --server <name> --tool <name> --args <json>'); process.exit(2); }

const env = { ...process.env };
if (key) env.QQ_BRIDGE_SELF_KEY = key;
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, script)], cwd: ROOT, env, stderr: 'pipe' });
const client = new Client({ name: 'case', version: '0.0.0' });
const t0 = Date.now();
const watchdog = setTimeout(() => { console.log(JSON.stringify({ ok: false, watchdog: true, ms: Date.now() - t0, error: 'watchdog timeout' })); process.exit(0); }, Math.max(8000, timeout + 15000));
try {
  await client.connect(transport);
  const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
  const blocks = Array.isArray(r?.content) ? r.content : [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const images = blocks.filter((b) => b.type === 'image').length;
  console.log(JSON.stringify({ ok: r?.isError !== true, ms: Date.now() - t0, images, text: text.slice(0, 4000) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, ms: Date.now() - t0, error: String(e?.message ?? e).slice(0, 1200) }));
} finally { try { await client.close(); } catch {} }
process.exit(0);

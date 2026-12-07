// tool-audit-console.mjs — 用控制台令牌直打桥接 handler，验证「MCP 之外的业务层」是否真的能用
// 用法: node scripts/tool-audit-console.mjs [--key group:780075412] [--out .dispatch-tmp/tool-audit/console.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const KEY = arg('--key', 'group:780075412');
const MASTER = arg('--master', '2861213709');
const OUT = path.resolve(ROOT, arg('--out', '.dispatch-tmp/tool-audit/console.json'));
const TOKEN = fs.readFileSync(path.join(ROOT, 'state/console-token'), 'utf8').trim();
const BASE = 'http://127.0.0.1:3100';
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();

// 只读、无副作用；写类和发送类不在这里跑
const CASES = [
  { tool: 'qq_get_prompt', method: 'GET', path: '/api/socialV2/prompt', q: { key: KEY }, expect: 'prompt|self|ok' },
  { tool: 'qq_get_unread_messages', method: 'GET', path: '/api/socialV2/unread', q: { key: KEY, limit: 20 }, expect: 'messages' },
  { tool: 'qq_get_recent_messages', method: 'GET', path: '/api/socialV2/recent', q: { key: KEY, limit: 3 }, expect: 'messages' },
  { tool: 'qq_social_state', method: 'GET', path: '/api/socialV2/state', q: { key: KEY }, expect: 'wake|unread|state' },
  { tool: 'qq_get_my_recent_messages', method: 'GET', path: '/api/socialV2/my-recent', q: { key: KEY, limit: 3 }, expect: 'messages' },
  { tool: 'qq_get_message_detail', method: 'GET', path: '/api/socialV2/message-detail', q: { key: KEY, messageId: '1' }, expect: 'message|error' },
  { tool: 'qq_get_active_members', method: 'GET', path: '/api/socialV2/active-members', q: { key: KEY, limit: 5 }, expect: 'members' },
  { tool: 'qq_get_group_members', method: 'GET', path: '/api/socialV2/group-members', q: { key: KEY, groupId: 780075412, limit: 5 }, expect: 'members' },
  { tool: 'qq_get_forward_msg', method: 'GET', path: '/api/socialV2/forward-message', q: { key: KEY, id: '1' }, expect: 'forward|nodes|error' },
  { tool: 'qq_list_stickers', method: 'GET', path: '/api/socialV2/sticker-list', q: { key: KEY, limit: 3 }, expect: 'stickers' },
  { tool: 'qq_get_self_image', method: 'GET', path: '/api/socialV2/self-image', q: { key: KEY }, expect: 'image|url|ok' },
  { tool: 'qq_list_voices', method: 'GET', path: '/api/socialV2/voices', q: { key: KEY, probe: 1 }, expect: 'voices' },
  { tool: 'qq_voice_profiles', method: 'GET', path: '/api/socialV2/voice-profiles', q: { key: KEY }, expect: 'profiles|current' },
  { tool: 'qq_list_loras', method: 'GET', path: '/api/loras/list', q: {}, expect: 'items|loras|count' },
  { tool: 'qq_download_status', method: 'GET', path: '/api/download/status', q: { key: KEY }, expect: 'tasks|status' },
  { tool: 'qq_asmr_styles', method: 'GET', path: '/api/asmr/styles', q: {}, expect: 'styles' },
  { tool: 'qq_asmr_search', method: 'POST', path: '/api/asmr/search', body: { q: 'ASMR', limit: 3 }, expect: 'works|hits' },
  { tool: 'qq_image_lookup', method: 'POST', path: '/api/image/lookup', body: { filePath: 'refs/out/dawan_zhou_00001_.png' }, expect: 'ok|status|clues' },
  { tool: 'qq_x_search', method: 'POST', path: '/api/x/search', body: { q: '测试' }, expect: 'posts|ok' },
  { tool: 'qq_get_message_images', method: 'GET', path: '/api/images/message', q: { key: KEY, messageId: '1' }, agentOnly: true },
  { tool: 'qq_listen_voice', method: 'POST', path: '/api/voice/listen', body: { key: KEY, messageId: '1' }, agentOnly: true },
];

const rows = [];
for (const c of CASES) {
  const url = BASE + c.path + (c.q && Object.keys(c.q).length ? '?' + qs(c.q) : '');
  const started = Date.now();
  let rec;
  try {
    const res = await fetch(url, {
      method: c.method,
      headers: { 'x-console-token': TOKEN, ...(c.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      body: c.method === 'POST' ? JSON.stringify(c.body ?? {}) : undefined,
      signal: AbortSignal.timeout(45000),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    const okFlag = json ? json.ok !== false : res.ok;
    const agentOnly = res.status === 403 && /agent token|会话令牌/.test(text);
    let verdict;
    if (agentOnly) verdict = 'AGENT_ONLY';
    else if (res.ok && okFlag) verdict = 'PASS';
    else verdict = 'FAIL';
    const fields = json && typeof json === 'object' ? Object.keys(json).slice(0, 8).join(',') : '';
    rec = { status: res.status, verdict, bytes: text.length, fields, sample: text.replace(/\s+/g, ' ').slice(0, 220) };
  } catch (e) {
    rec = { status: 0, verdict: 'ERROR', sample: String(e?.message ?? e).slice(0, 160) };
  }
  rows.push({ tool: c.tool, method: c.method, path: c.path, ms: Date.now() - started, ...rec });
}
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), key: KEY, rows }, null, 2));
const tally = {}; for (const r of rows) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
console.log('[console] ' + OUT + ' ' + JSON.stringify(tally));
for (const r of rows) console.log('  ' + String(r.verdict).padEnd(11) + ' ' + r.tool.padEnd(28) + (r.status || '') + ' ' + String(r.sample || '').slice(0, 110));

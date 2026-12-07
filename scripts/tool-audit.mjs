// tool-audit.mjs — 逐功能验收：按域调用全部 MCP 工具，记录 verdict
// 用法: node scripts/tool-audit.mjs --domain A|B|C|D|E|all [--only tool1,tool2] [--out dir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const DOMAIN = arg('--domain', 'all');
const ONLY = String(arg('--only', '')).split(',').filter(Boolean);
const OUTDIR = path.resolve(ROOT, arg('--out', '.dispatch-tmp/tool-audit'));
const KEY = arg('--key', 'group:780075412');
const MASTER = arg('--master', '2861213709');
const INVMAP = { snowluma: 'src/mcp-snowluma-safe.js', 'snowluma-host': 'src/mcp-host-server.js', 'web-search': 'src/mcp-web-search-safe.js', comfy: 'src/mcp-comfy.js', refs: 'src/mcp-refs.js' };

const inv = JSON.parse(fs.readFileSync(path.join(ROOT, '.dispatch-tmp/tool-audit/inventory.json'), 'utf8'));
const all = [];
for (const [server, v] of Object.entries(inv.servers)) for (const t of (v.tools || [])) all.push({ server, ...t });

const DOMAINS = {
  A: ['qq_send_group_message','qq_reply','qq_send_private_message','qq_send_burst','qq_send_message','qq_recall_message','qq_send_poke','qq_send_local_image','qq_send_sticker','qq_send_voice','qq_video_to_gif','qq_gallery_fetch'],
  B: ['qq_status','qq_selfcheck','qq_get_prompt','qq_get_unread_messages','qq_get_recent_messages','qq_social_state','qq_mark_read','qq_set_wake_config','qq_wait_for_messages','qq_report_feedback','qq_get_my_recent_messages','qq_get_message_detail','qq_get_active_members','qq_get_group_members','qq_get_forward_msg','qq_get_message_images','qq_listen_voice','snowluma_status'],
  C: ['qq_memory_append','qq_memory_query','qq_memory_remove','qq_memory_clear','qq_slang_query','qq_slang_submit','qq_meme_search','qq_meme_add','qq_alias_remember','qq_list_stickers','qq_get_sticker_image','qq_collect_sticker','qq_sticker_note','qq_set_sticker_remark','qq_get_self_image','qq_list_voices'],
  D: ['qq_read_page','qq_browse','qq_watch_video','qq_save_message_image','qq_save_media_url','qq_image_lookup','qq_x_search','qq_list_loras','qq_download_status','qq_voice_profiles','qq_voice_switch','qq_asmr_search','qq_asmr_tracks','qq_asmr_styles','qq_voice_learn','qq_sing_song','qq_download_model','qq_asmr_learn'],
  E: ['comfy_catalog','comfy_nodes','comfy_tags','comfy_check','comfy_audit','comfy_prescreen','comfy_compare','comfy_draw','comfy_graph','comfy_upscale','refs_search','refs_info','refs_pick','web_search','web_fetch','image_search','image_view','image_lookup','character_lookup','moegirl_page','hot_list'],
};

// 参数模板：按属性名给安全值
const DEFAULTS = {
  key: KEY, token: 'audit-invalid-token', groupId: 780075412, userId: 2861213709, targetUserId: 2861213709,
  message: '自动化验收：这是一条测试消息', text: '自动化验收：这是一条测试消息',
  messages: ['验收一', '验收二'], target: 'bilibili', url: 'https://example.com',
  q: '测试', query: '双马尾', name: 'P040', workId: 'q', content: '验收用黑话词',
  alias: '验收外号', category: 'pendingThought', stickerId: 'x', messageId: '1',
  id: '1', path: 'refs/out', source: 'https://example.com', type: 'lora',
  instruction: '测试', graph: {}, generated: 'refs/out', reference: 'refs/out',
  maxChars: 500, purpose: 'reply', config: { keywords: ['验收'] }, timeoutMs: 3000,
  replyToMessageId: 1, mode: 'x-account', count: 1, limit: 3, offset: 0, throughSeq: 0,
  keyword: 'KSampler', kind: 'lora', baseKind: 'illustrious', usage: 'illustrious',
  lang: 'JPN', ext: 'mp3', voice: 'x', title: '测试', by: 'keyword',
};
// 每个工具的特殊用例（覆盖默认）
const CASES = {
  qq_status: { args: {} },
  qq_selfcheck: { args: { key: KEY, token: DEFAULTS.token } },
  qq_get_prompt: { args: { key: KEY, token: DEFAULTS.token } },
  qq_get_unread_messages: { args: { key: KEY, token: DEFAULTS.token } },
  qq_get_recent_messages: { args: { key: KEY, token: DEFAULTS.token, limit: 3 } },
  qq_social_state: { args: { key: KEY, token: DEFAULTS.token } },
  qq_mark_read: { args: { key: KEY, token: DEFAULTS.token, throughSeq: 0 } },
  qq_set_wake_config: { args: { key: KEY, token: DEFAULTS.token, config: { triggers: { keywords: ['验收'] } } } },
  qq_wait_for_messages: { args: { key: KEY, token: DEFAULTS.token, purpose: 'reply', timeoutMs: 1500 } },
  qq_report_feedback: { args: { key: KEY, token: DEFAULTS.token, message: '自动化验收反馈' } },
  qq_get_my_recent_messages: { args: { key: KEY, token: DEFAULTS.token, limit: 3 } },
  qq_get_message_detail: { args: { key: KEY, token: DEFAULTS.token, messageId: '1' } },
  qq_get_active_members: { args: { key: KEY, token: DEFAULTS.token } },
  qq_get_group_members: { args: { key: KEY, token: DEFAULTS.token, groupId: 780075412 } },
  qq_get_forward_msg: { args: { key: KEY, token: DEFAULTS.token, id: '1' } },
  qq_get_message_images: { args: { key: KEY, token: DEFAULTS.token, messageId: '1' } },
  qq_listen_voice: { args: { key: KEY, token: DEFAULTS.token, messageId: '1' } },
  snowluma_status: { args: {} },
  qq_send_group_message: { args: { groupId: 780075412, message: '验收消息' } },
  qq_reply: { args: { groupId: 780075412, replyToMessageId: 1, message: '验收回复' } },
  qq_send_private_message: { args: { userId: 2861213709, message: '验收私聊' } },
  qq_send_burst: { args: { groupId: 780075412, messages: ['验收一', '验收二'] } },
  qq_send_message: { args: { key: KEY, message: '验收消息' } },
  qq_recall_message: { args: { count: 1 } },
  qq_send_poke: { args: { targetUserId: 2861213709 } },
  qq_send_local_image: { args: { path: 'refs/out' } },
  qq_send_sticker: { args: { stickerId: 'x' } },
  qq_send_voice: { args: { voice: 'x' } },
  qq_video_to_gif: { args: { url: 'https://example.com/a.mp4', send: false } },
  qq_gallery_fetch: { args: { url: 'https://example.com' } },
  qq_memory_append: { args: { category: 'pendingThought', content: '验收记忆' } },
  qq_memory_query: { args: {} },
  qq_memory_remove: { args: { category: 'pendingThought', content: '验收记忆' } },
  qq_memory_clear: { args: { category: 'pendingThought' } },
  qq_slang_query: { args: {} },
  qq_slang_submit: { args: { content: '验收黑话' } },
  qq_alias_remember: { args: { name: '验收人', alias: '验收外号' } },
  qq_list_stickers: { args: {} },
  qq_get_sticker_image: { args: { stickerId: 'x' } },
  qq_collect_sticker: { args: { messageId: '1' } },
  qq_sticker_note: { args: { stickerId: 'x', note: '验收' } },
  qq_set_sticker_remark: { args: { stickerId: 'x', remark: '验收' } },
  qq_get_self_image: { args: {} },
  qq_list_voices: { args: {} },
  qq_read_page: { args: { url: 'https://example.com' } },
  qq_browse: { args: { target: 'bilibili', keyword: 'B站', scrolls: 1, shots: 2, token: DEFAULTS.token } },
  qq_watch_video: { args: { url: 'https://www.bilibili.com/video/BV1GJ411x7h7', frames: 6, maxSeconds: 30, token: DEFAULTS.token } },
  qq_save_message_image: { args: { key: KEY, token: DEFAULTS.token, messageId: '1' } },
  qq_save_media_url: { args: { key: KEY, token: DEFAULTS.token, url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/47/PNG_transparency_demonstration_1.png/280px-PNG_transparency_demonstration_1.png', kind: 'image' } },
  qq_image_lookup: { args: { key: KEY, token: DEFAULTS.token, url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/47/PNG_transparency_demonstration_1.png/280px-PNG_transparency_demonstration_1.png' } },
  qq_x_search: { args: { key: KEY, token: DEFAULTS.token, q: 'cosplay', media: true } },
  qq_list_loras: { args: { key: KEY, token: DEFAULTS.token } },
  qq_download_status: { args: { key: KEY, token: DEFAULTS.token } },
  qq_voice_profiles: { args: { key: KEY, token: DEFAULTS.token } },
  qq_voice_switch: { args: { key: KEY, token: DEFAULTS.token, name: '不存在' } },
  qq_asmr_search: { args: { key: KEY, token: DEFAULTS.token, q: '耳舐め', limit: 3 } },
  qq_asmr_tracks: { args: { workId: 243448 } },
  qq_asmr_styles: { args: { key: KEY, token: DEFAULTS.token } },
  comfy_catalog: { args: {} },
  comfy_nodes: { args: { keyword: 'KSampler' } },
  comfy_tags: { args: { query: '双马尾' } },
  comfy_check: { args: { path: 'refs/out/dawan_zhou_00001_.png', preview: true } },
  comfy_audit: { args: { path: 'refs/out/dawan_zhou_00001_.png' } },
  comfy_prescreen: { args: { path: 'refs/out/dawan_zhou_00001_.png' } },
  comfy_compare: { args: { generated: 'refs/out/dawan_zhou_00001_.png', reference: 'refs/out/eldreda_default_00001_.png' } },
  comfy_draw: { args: { prompt: '自动化验收 1girl solo', size: '832x1216', steps: 8 }, skip: '出图耗时数分钟，单独跑' },
  comfy_graph: { args: { graph: {} }, skip: '空图必失败，单独构造用例' },
  comfy_upscale: { args: { path: 'refs/out' }, skip: '需先有底图' },
  qq_voice_learn: { args: { source: 'https://example.com/a.mp3', name: '验收' }, skip: '要下载音频再跑音色克隆，分钟级，单独跑' },
  qq_sing_song: { args: { source: 'https://example.com/a.mp3' }, skip: '整首换音色+切语音条，分钟级，单独跑' },
  qq_download_model: { args: { type: 'lora', source: 'hf:test/test/x.safetensors' }, skip: '会真的下载模型文件，不自动化跑' },
  qq_asmr_learn: { args: { workId: 'q' }, skip: '需 ASR+声学画像，分钟级，单独跑' },
  refs_search: { args: { query: '双马尾' } },
  refs_info: { args: { name: 'P040' } },
  refs_pick: { args: { name: 'P040' } },
  web_search: { args: { query: '测试' } },
  web_fetch: { args: { url: 'https://example.com' } },
  image_search: { args: { query: '初音未来' } },
  image_view: { args: { url: 'https://picsum.photos/seed/audit/300/300' } },
  image_lookup: { args: { filePath: 'refs/out/dawan_zhou_00001_.png' } },
  character_lookup: { args: { name: '初音未来' } },
  moegirl_page: { args: { title: '初音未来' } },
  hot_list: { args: {} },
};

const DOMAIN_OF = {};
for (const [d, list] of Object.entries(DOMAINS)) for (const n of list) DOMAIN_OF[n] = d;
if (DOMAIN_OF['snowluma_status'] === undefined) DOMAIN_OF['snowluma_status'] = 'B';

function buildArgs(t) {
  const args = CASES[t.name]?.args ? { ...CASES[t.name].args } : {};
  if (!CASES[t.name]?.args) {
    for (const p of (t.props || [])) if (p in DEFAULTS) args[p] = DEFAULTS[p];
  }
  // CASES 只写业务参数时，required 里的 key/token 等仍要补齐，否则一律 -32602
  for (const r of (t.required || [])) if (!(r in args)) args[r] = (r in DEFAULTS) ? DEFAULTS[r] : 'x';
  // key/token 常被写成 optional，但统一闸仍按「schema 声明了 key」强制校验，必须补
  for (const p of (t.props || [])) if ((p === 'key' || p === 'token') && !(p in args)) args[p] = DEFAULTS[p];
  return args;
}

function classify(t, r) {
  const text = r.text || '';
  if (r.watchdog) return 'TIMEOUT';
  // 令牌闸（会话令牌 / agent token）与会话内对话闸（v2SessionInterjectionError）都属"被闸挡下、
  // 不是工具缺陷"，统一记 AUTH_GATED，闸层写在 detail 原文里。
  if (/会话令牌|未授权|无权限|token 无效|超出频率|限频|必须携带 agent token|当前轮次未确认来自 QQ/.test(text)) return 'AUTH_GATED';
  if (r.timeout) return 'TIMEOUT';
  if (r.ok && !r.isError) return 'PASS';
  if (/^MCP error -32602|Invalid arguments|Input validation/.test(text)) return 'SCHEMA_ERR';
  if (r.isError || !r.ok) return 'FAIL';
  return 'PASS';
}

const TARGETS = ONLY.length ? all.filter((t) => ONLY.includes(t.name)) : all.filter((t) => DOMAIN === 'all' || DOMAIN_OF[t.name] === DOMAIN);
const results = [];
fs.mkdirSync(OUTDIR, { recursive: true });

for (const server of [...new Set(TARGETS.map((t) => t.server))]) {
  const list = TARGETS.filter((t) => t.server === server);
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, INVMAP[server])], cwd: ROOT, env: { ...process.env, QQ_BRIDGE_SELF_KEY: KEY }, stderr: 'ignore' });
  const client = new Client({ name: 'audit', version: '0.0.0' });
  try { await client.connect(transport); } catch (e) {
    for (const t of list) results.push({ tool: t.name, server, verdict: 'SERVER_DOWN', detail: String(e?.message ?? e).slice(0, 200) });
    continue;
  }
  for (const t of list) {
    const c = CASES[t.name] || {};
    const started = Date.now();
    if (c.skip) { results.push({ tool: t.name, server, verdict: 'SKIP', detail: c.skip, args: null, ms: 0 }); continue; }
    const args = buildArgs(t);
    let rec;
    try {
      const timeout = t.name === 'qq_wait_for_messages' ? 12000 : 45000;
      const r = await client.callTool({ name: t.name, arguments: args }, undefined, { timeout });
      const blocks = Array.isArray(r?.content) ? r.content : [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      rec = { ok: r?.isError !== true, isError: r?.isError === true, images: blocks.filter((b) => b.type === 'image').length, text };
    } catch (e) {
      const msg = String(e?.message ?? e);
      rec = { ok: false, isError: true, text: msg, timeout: /timed out|timeout/i.test(msg) };
    }
    results.push({ tool: t.name, server, args, ms: Date.now() - started, images: rec.images || 0, verdict: classify(t, rec), detail: String(rec.text || '').replace(/\s+/g, ' ').slice(0, 600) });
  }
  try { await client.close(); } catch {}
}

const file = path.join(OUTDIR, 'domain-' + DOMAIN + '.json');
fs.writeFileSync(file, JSON.stringify({ domain: DOMAIN, at: new Date().toISOString(), key: KEY, results }, null, 2));
const tally = {};
for (const r of results) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
console.log('[audit] ' + file);
console.log('[audit] ' + results.length + ' tools ' + JSON.stringify(tally));
for (const r of results) console.log('  ' + r.verdict.padEnd(11) + ' ' + r.tool.padEnd(28) + ' ' + String(r.detail || '').slice(0, 90));
process.exit(0);

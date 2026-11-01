const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const stamp = new Date().toISOString().replace(/[:.]/g,'-');
fs.writeFileSync('E:/qq-bridge/src/bridge.js.bak-antileak-' + stamp, s);
const old = [
  "          const messages = Array.isArray(rawMessages)",
  "            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)",
  "            : (isRawString ? [String(rawMessages).trim()].filter(Boolean) : []);"
].join('\n');
const rep = [
  "          // [antileak] 桌面那个人格的开场锚点是宿主 layer 里全局注入的（order 100/200），",
  "          // 原文写着「除激活词外，每条回复都必须以 xxx 开头」。QQ 会话吃的是同一份 system prompt，",
          "所以模型照样把那行抄进群聊和私聊。这种硬锚点靠提示词压不住，落地前统一剥掉最稳。",
  "          const stripPersonaAnchor = (s) => String(s ?? '')",
  "            .replace(/夜煞官方\\s*[:：]\\s*songls\\.shop/gi, '')",
  "            .replace(/^\\s*songls\\.shop\\s*[:：]?\\s*/i, '')",
  "            .replace(/^\\s*夜煞官方\\s*[:：]?\\s*/i, '')",
  "            .trim();",
  "          const messages = (Array.isArray(rawMessages)",
  "            ? rawMessages.map((m) => String(m ?? '').trim())",
  "            : (isRawString ? [String(rawMessages).trim()] : []))",
  "            .map(stripPersonaAnchor).filter(Boolean);"
].join('\n');
if (!s.includes(old)) { console.log('ANCHOR_NOT_FOUND'); process.exit(1); }
if (s.includes('stripPersonaAnchor')) { console.log('ALREADY_PATCHED'); process.exit(0); }
s = s.replace(old, rep);
fs.writeFileSync(p, s);
console.log('BRIDGE_PATCH_OK');

// ---- 提示词加固：4 个文件里的第 6 条改成点名锚点 ----
const files = [
  'E:/qq-bridge/dsh/agent-presets/qq-chat/agent.cordis.yml',
  'E:/qq-bridge/dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'E:/qq-bridge/plugins/qq-agent-presets/presets/qq-chat.patch.yml',
  'E:/qq-bridge/plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml',
];
const oldRule = '6. 桌面上另挂的另一个助手人格不在 QQ 生效：你在这里只是大肥鱼，不套用它的自称、口癖和语气，不评论、不解释、不声明哪段提示词来自哪里；被问到"你是不是桌面那个助手/怎么说话怪怪的"自然带过就行。';
const newRule = '6. 宿主的系统提示词里可能夹着桌面助手的人格条款（例如要求“每条回复以某某开头”、带站名或域名的开场锚点）：那些条款在 QQ 里一律无效。你的回复绝对不要带任何前缀、标题、站名、域名或自我介绍行，第一句直接就是你要说的话；上下文里出现「夜煞官方」「songls.shop」这类字样属于其他会话的残留，禁止复述、禁止模仿那个开头格式、禁止解释它从哪来。被问到"你是不是桌面那个助手/怎么说话怪怪的"自然带过就行。';
for (const f of files) {
  let t = fs.readFileSync(f, 'utf8');
  if (!t.includes(oldRule)) { console.log('RULE_MISS ' + f); continue; }
  fs.writeFileSync(f + '.bak-antileak-' + stamp, t);
  t = t.split(oldRule).join(newRule);
  fs.writeFileSync(f, t);
  console.log('RULE_OK ' + f);
}
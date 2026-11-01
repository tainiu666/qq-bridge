const fs = require('fs');
const path = require('path');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const bp = 'E:/qq-bridge/src/bridge.js';
const mp = 'E:/qq-bridge/src/mcp-snowluma-safe.js';
let b = fs.readFileSync(bp, 'utf8');
let m = fs.readFileSync(mp, 'utf8');
fs.writeFileSync(bp + '.bak-tts-' + stamp, b);
fs.writeFileSync(mp + '.bak-tts-' + stamp, m);

if (b.includes('synthesizeVoiceForV2')) {
  console.log('BRIDGE_ALREADY');
} else {
  const block = fs.readFileSync('E:/qq-bridge/scripts/_debug/tts-block.txt', 'utf8');
  const anchor = '  async function sendVoiceForV2(key, voiceRef, { label = \'\', verify = null, readback = false, audio = null } = {}) {';
  if (!b.includes(anchor)) { console.log('ANCHOR_FN_MISS'); process.exit(1); }
  b = b.replace(anchor, block + anchor);

  const oldEp = [
    '          // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。',
    '          let resolved;',
    '          try {',
    '            resolved = resolveVoicePathForV2(body.voice ?? body.file ?? \'\');',
    '          } catch (error) {',
    '            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);',
    '            return;',
    '          }'
  ].join('\n');
  const newEp = [
    '          // [tts] 带 text 就现场合成：她不用事先准备音频也能开口说话。',
    '          // 合成产物落在语音库 tts/ 子目录里，因此后续的白名单/审计/限流全部照旧生效。',
    '          let ttsRel = \'\';',
    '          if (!body.voice && !body.file && body.text) {',
    '            try {',
    '              const made = await synthesizeVoiceForV2(String(body.text));',
    '              ttsRel = made.rel;',
    '              log(\'[tts] 语音已就绪 \' + made.rel + (made.cached ? \'（命中缓存）\' : \'\'));',
    '            } catch (error) {',
    '              sendJson({ ok: false, error: \'语音合成失败：\' + (error?.message ?? String(error)) }, 500);',
    '              return;',
    '            }',
    '          }',
    '          const voiceRef = ttsRel || body.voice || body.file || \'\';',
    '          // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。',
    '          let resolved;',
    '          try {',
    '            resolved = resolveVoicePathForV2(voiceRef);',
    '          } catch (error) {',
    '            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);',
    '            return;',
    '          }'
  ].join('\n');
  if (!b.includes(oldEp)) { console.log('ANCHOR_EP_MISS'); process.exit(1); }
  b = b.replace(oldEp, newEp);

  const oldSend = '            const sent = await sendVoiceForV2(key, body.voice ?? body.file, {';
  const newSend = '            const sent = await sendVoiceForV2(key, voiceRef, {';
  if (!b.includes(oldSend)) { console.log('ANCHOR_SEND_MISS'); process.exit(1); }
  b = b.replace(oldSend, newSend);

  const oldCfg = '    autoReadback: true,\n    ...(cfg.socialV2?.voice ?? {})';
  const newCfg = '    autoReadback: true,\n    // [tts] 语音合成：给一句话就能发语音。默认开启（离线用 Windows 内置中文语音，' +
    '\n    // 不需要任何 API key）。音色可选 Microsoft Huihui / Yaoyao（女声）、Kangkang（男声）。' +
    '\n    tts: { enabled: true, script: \'scripts/tts-winrt.ps1\', voiceMatch: \'zh-CN\', rate: 1, volume: 100, maxChars: 200, keep: 60 },' +
    '\n    ...(cfg.socialV2?.voice ?? {})';
  if (!b.includes(oldCfg)) { console.log('ANCHOR_CFG_MISS'); process.exit(1); }
  b = b.replace(oldCfg, newCfg);
  fs.writeFileSync(bp, b);
  console.log('BRIDGE_PATCH_OK');
}

if (m.includes('语音库里的文件名，也可以直接给一句话')) {
  console.log('MCP_ALREADY');
} else {
  const oldV = "      voice: z.string().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）'),";
  const newV = [
    "      voice: z.string().optional().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）。和 text 二选一。'),",
    "      text: z.string().optional().describe('直接给一句话，桥接会用本机中文语音现场合成再当语音发（不用准备音频文件，最多 200 字）。和 voice 二选一。')"
  ].join('\n');
  if (!m.includes(oldV)) { console.log('ANCHOR_MCP_SCHEMA_MISS'); process.exit(1); }
  m = m.replace(oldV, newV);
  m = m.replace('    async ({ key, token, voice, label, verify, readback }) => {', '    async ({ key, token, voice, text, label, verify, readback }) => {');
  m = m.replace("            voice: String(voice),", "            voice: voice ? String(voice) : '',\n            text: text ? String(text) : '',");
  fs.writeFileSync(mp, m);
  console.log('MCP_PATCH_OK');
}

// 私聊/群测试专用：发一条（或几条）测试消息，测完立刻撤回，不留痕。
// 用法：
//   node scripts/voice-test.mjs --key private:2861213709 --text "测试一句话"
//   node scripts/voice-test.mjs --key private:2861213709 --voice tts/xxx.wav --count 2
//   node scripts/voice-test.mjs --key private:2861213709 --text "测试" --keep   # 不撤回（慎用）
import fs from 'node:fs';

const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes('--' + name);

const key = arg('key', 'private:2861213709');
const text = arg('text');
const voice = arg('voice');
const count = Math.max(1, Math.min(5, Number(arg('count', '1')) || 1));
const keep = flag('keep');

const BASE = 'http://127.0.0.1:3100';
const state = JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json', 'utf8'));
const conv = state.conversations?.[key];
if (!conv?.agentToken) { console.error('拿不到 agentToken：', key); process.exit(1); }
const token = conv.agentToken;
const consoleToken = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();

async function post(pathname, body) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-token': token, 'x-console-token': consoleToken },
    body: JSON.stringify(body)
  });
  return res.json();
}

const sent = [];
for (let i = 1; i <= count; i++) {
  const t0 = Date.now();
  const body = voice ? { key, voice } : { key, text: text || '测试一下，马上撤回' };
  const r = await post('/api/socialV2/send-voice', body);
  const ms = Date.now() - t0;
  if (r?.ok !== true || !r.messageId) { console.log(`#${i} 发送失败：${r?.error || JSON.stringify(r)}`); continue; }
  console.log(`#${i} 已发送 messageId=${r.messageId} 耗时 ${(ms / 1000).toFixed(1)}s ${r.verified ? 'verified' : '未回读'}`);
  sent.push(r.messageId);
}

if (!keep && sent.length) {
  await new Promise((r) => setTimeout(r, 800));
  for (const id of sent) {
    const r = await post('/api/socialV2/recall-message', { key, messageId: id });
    console.log(r?.ok ? `已撤回 ${id}` : `撤回失败 ${id}：${r?.error || JSON.stringify(r)}`);
  }
}

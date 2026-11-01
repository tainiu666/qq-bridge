import fs from 'node:fs';
import path from 'node:path';
const ROOT = 'E:/qq-bridge';
const STATE = path.join(ROOT, 'state');
const CT = fs.readFileSync(path.join(STATE, fs.readdirSync(STATE).find((f) => /console.*token/i.test(f))), 'utf8').trim();
const sv = JSON.parse(fs.readFileSync(path.join(STATE, 'social-v2.json'), 'utf8'));
const AT = sv.conversations['private:2861213709'].agentToken;
const H = { 'x-console-token': CT };
async function post(url, body, headers) {
  const r = await fetch('http://127.0.0.1:3100' + url, { method: 'POST', headers: { ...H, 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) });
  return r.text();
}
for (const name of ['kobo', 'kobo-auto']) {
  const sw = await post('/api/socialV2/voice-switch', { name });
  const t0 = Date.now();
  const out = await post('/api/socialV2/send-voice', { key: 'private:2861213709', text: '这句是用' + name + '这个嗓子说的。' }, { 'x-agent-token': AT });
  let d = {}; try { d = JSON.parse(out); } catch {}
  console.log(name, 'switch=' + JSON.parse(sw).ok, 'send=' + d.ok, 'took=' + (Math.round((Date.now() - t0) / 100) / 10) + 's', 'file=' + (d.file || d.error));
}
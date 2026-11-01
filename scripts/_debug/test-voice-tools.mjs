import fs from 'node:fs';
import path from 'node:path';
const ROOT = 'E:/qq-bridge';
const STATE = path.join(ROOT, 'state');
const tokFile = fs.readdirSync(STATE).find((f) => /console.*token/i.test(f));
const CT = fs.readFileSync(path.join(STATE, tokFile), 'utf8').trim();
const BASE = 'http://127.0.0.1:3100';
const H = { 'x-console-token': CT };
async function j(url, init) {
  const r = await fetch(BASE + url, init || {});
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { status: r.status, raw: t.slice(0, 200) }; }
}
const p = await j('/api/socialV2/voice-profiles', { headers: H });
console.log('PROFILES', p.ok, 'active=' + p.active, 'count=' + p.count, JSON.stringify((p.profiles || []).map((x) => x.name + (x.active ? '*' : ''))));
const s = await j('/api/socialV2/voice-switch', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'kobo-clean' }) });
console.log('SWITCH', s.ok, s.active, s.cloneRef || s.error);
const t0 = Date.now();
const v = await j('/api/socialV2/send-voice', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'private:2861213709', text: '爸爸你听，我现在换到显卡上跑了，声音是不是一下子就出来了？' }) });
console.log('SENDVOICE', v.ok, Math.round((Date.now() - t0) / 100) / 10 + 's', v.detail || v.error || '', v.messageId || '');
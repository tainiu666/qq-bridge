import fs from 'node:fs';
const raw = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
let tok = raw;
try { const j = JSON.parse(raw); tok = j.token || j.consoleToken || raw; } catch {}
const H = { 'x-console-token': tok, 'content-type': 'application/json' };
const r1 = await fetch('http://127.0.0.1:3100/api/socialV2/wake', { method: 'POST', headers: H, body: JSON.stringify({ key: 'group:780075412', reason: 'atMention@3345' }) });
console.log('wake ->', r1.status, (await r1.text()).replace(/\s+/g,' ').slice(0, 160));
for (let i = 0; i < 14; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = JSON.parse(fs.readFileSync('E:/qq-bridge/state/sessions.json','utf8'));
  const keys = Object.keys(s.sessions || {});
  if (i % 3 === 0) console.log(i, JSON.stringify(keys));
  if (keys.some((k) => k.includes('#guest'))) { console.log('GUEST_SLOT_CREATED at', i*5+'s', JSON.stringify(s.sessions)); break; }
}

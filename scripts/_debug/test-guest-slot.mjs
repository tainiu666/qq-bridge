import fs from 'node:fs';
const raw = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
let tok = raw;
try { const j = JSON.parse(raw); tok = j.token || j.consoleToken || raw; } catch {}
const H = { 'x-console-token': tok, 'content-type': 'application/json' };
const B = 'http://127.0.0.1:3100';
const r1 = await fetch(B + '/api/socialV2/wake', { method: 'POST', headers: H, body: JSON.stringify({ key: 'group:780075412', reason: 'atMention@3345' }) });
console.log('wake ->', r1.status, (await r1.text()).slice(0, 200));
for (let i = 0; i < 12; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const r2 = await fetch(B + '/api/sessions', { headers: H });
  const j = await r2.json();
  const keys = Object.keys(j.sessions || j);
  console.log(i, JSON.stringify(keys));
  if (keys.some((k) => k.includes('#guest'))) { console.log('GUEST_SLOT_CREATED', JSON.stringify(j.sessions || j)); break; }
}

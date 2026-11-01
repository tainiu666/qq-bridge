import fs from 'node:fs';
const raw = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
let tok = raw; try { const j = JSON.parse(raw); tok = j.token || raw; } catch {}
const H = { 'x-console-token': tok, 'content-type': 'application/json' };
const B = 'http://127.0.0.1:3100';
const r1 = await fetch(B + '/api/session/reset', { method: 'POST', headers: H, body: JSON.stringify({ key: 'group:780075412#guest' }) });
console.log('reset ->', r1.status, (await r1.text()).replace(/\s+/g,' ').slice(0,120));
await new Promise((r) => setTimeout(r, 1500));
const r2 = await fetch(B + '/api/socialV2/wake', { method: 'POST', headers: H, body: JSON.stringify({ key: 'group:780075412', reason: 'atMention@seq3345' }) });
console.log('wake ->', r2.status, (await r2.text()).replace(/\s+/g,' ').slice(0,150));
for (let i = 0; i < 10; i++) {
  await new Promise((r) => setTimeout(r, 6000));
  const s = JSON.parse(fs.readFileSync('E:/qq-bridge/state/sessions.json','utf8'));
  if (i === 0 || i === 9) console.log(i*6+'s', JSON.stringify(s.sessions));
}

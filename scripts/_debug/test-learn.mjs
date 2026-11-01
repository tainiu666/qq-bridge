import fs from 'node:fs';
import path from 'node:path';
const ROOT = 'E:/qq-bridge';
const STATE = path.join(ROOT, 'state');
const tokFile = fs.readdirSync(STATE).find((f) => /console.*token/i.test(f));
const CT = fs.readFileSync(path.join(STATE, tokFile), 'utf8').trim();
const t0 = Date.now();
const r = await fetch('http://127.0.0.1:3100/api/socialV2/voice-learn', {
  method: 'POST',
  headers: { 'x-console-token': CT, 'content-type': 'application/json' },
  body: JSON.stringify({ source: 'E:/qq-bridge/state/voices/_raw/BV1b9vZBNEz1.wav', name: 'kobo-auto', separate: true })
});
const t = await r.text();
console.log('LEARN', r.status, Math.round((Date.now() - t0) / 1000) + 's', t.slice(0, 500));
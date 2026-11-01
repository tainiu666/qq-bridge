import fs from 'node:fs';
const cfg = JSON.parse(fs.readFileSync('E:/qq-bridge/config.json', 'utf8'));
const token = cfg.consoleToken;
const source = process.argv[2];
const names = (process.argv[3] || 't1,t2').split(',');
for (const name of names) {
  const t0 = Date.now();
  const res = await fetch('http://127.0.0.1:3100/api/socialV2/voice-learn', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-token': token },
    body: JSON.stringify({ source, name, separate: true }),
  });
  const text = await res.text();
  console.log(name, res.status, ((Date.now() - t0) / 1000).toFixed(1) + 's', text.slice(0, 320));
}

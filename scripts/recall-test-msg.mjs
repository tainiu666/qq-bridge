import fs from 'node:fs';
const cfg = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const HTTP = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TOKEN = String(cfg.snowluma?.accessToken || '');
const ids = process.argv.slice(2).map(Number).filter(Boolean);
for (const id of ids) {
  try {
    const r = await fetch(HTTP + '/delete_msg', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: 'Bearer ' + TOKEN } : {}) },
      body: JSON.stringify({ message_id: id }),
      signal: AbortSignal.timeout(30000)
    });
    const b = await r.json().catch(() => ({}));
    console.log(id, '=>', JSON.stringify(b).slice(0, 140));
  } catch (e) { console.log(id, '=> 异常', e?.message ?? e); }
}

import fs from 'node:fs';
import http from 'node:http';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const get = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: 3100, path: p, headers: { 'x-console-token': tok } }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b));
  }).on('error', rej);
});
const raw = await get('/api/roles');
console.log(raw.slice(0, 900));

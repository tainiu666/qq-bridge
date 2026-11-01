import fs from 'node:fs';
import http from 'node:http';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const post = (p, body) => new Promise((res, rej) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port: 3100, path: p, method: 'POST', headers: { 'x-console-token': tok, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b));
  });
  req.on('error', rej); req.write(data); req.end();
});
console.log('reset: ' + (await post('/api/session/reset', { key: 'group:780075412#guest' })).slice(0, 160));
await new Promise((r) => setTimeout(r, 3000));
console.log('wake: ' + (await post('/api/socialV2/wake', { key: 'group:780075412', reason: 'selfstudy' })).slice(0, 160));
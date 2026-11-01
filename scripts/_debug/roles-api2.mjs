import fs from 'node:fs';
import http from 'node:http';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const get = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: 3100, path: p, headers: { 'x-console-token': tok } }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b));
  }).on('error', rej);
});
const j = JSON.parse(await get('/api/roles'));
for (const it of j.summaries) {
  console.log(String(it.name).padEnd(14) + ' chars=' + it.chars + ' v1=' + it.charsV1 + ' v2=' + it.charsV2 + ' warnings=' + it.warnings + (it.hasModeTags ? ' TAGGED' : '') + (it.truncated ? ' TRUNC' : ''));
}

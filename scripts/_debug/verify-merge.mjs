import fs from 'node:fs';
import http from 'node:http';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const sv = JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json', 'utf8'));
const get = (p, k) => new Promise((res, rej) => {
  const headers = { 'x-console-token': tok };
  const at = sv.conversations?.[k]?.agentToken;
  if (at) headers['x-agent-token'] = at;
  http.get({ host: '127.0.0.1', port: 3100, path: p, headers }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b));
  }).on('error', rej);
});
const roles = JSON.parse(await get('/api/roles')).summaries;
console.log('--- 角色卡 ---');
for (const it of roles) console.log('  ' + String(it.name).padEnd(10) + ' v2=' + it.charsV2 + ' warnings=' + it.warnings);
for (const k of ['group:780075412', 'private:2861213709']) {
  try {
    const j = JSON.parse(await get('/api/socialV2/prompt?key=' + encodeURIComponent(k), k));
    console.log('--- ' + k + ' ---');
    console.log('  role=' + JSON.stringify(j.role?.name) + ' scope=' + j.role?.scope + ' hintLen=' + String(j.role?.hint ?? '').length + ' 有称呼纪律=' + String(j.role?.hint ?? '').includes('称呼纪律'));
  } catch (e) { console.log('--- ' + k + ' ERR ' + e.message); }
}

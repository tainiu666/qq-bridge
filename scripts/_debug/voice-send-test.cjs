const fs = require('fs');
const http = require('http');
const key = process.argv[2] || 'private:2861213709';
const text = process.argv[3] || '主人，人家现在会说话了，你听见没有嘛。';
const st = JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json', 'utf8'));
const conv = (st.conversations || {})[key] || {};
const token = conv.agentToken || '';
if (!token) { console.log('NO_AGENT_TOKEN for ' + key); process.exit(1); }
const ct = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const body = JSON.stringify({ key, text, token, verify: true });
const r = http.request({ host: '127.0.0.1', port: 3100, path: '/api/socialV2/send-voice', method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-token': token, 'x-console-token': ct, 'content-length': Buffer.byteLength(body) } }, (x) => {
  let b = '';
  x.on('data', (c) => { b += c; });
  x.on('end', () => console.log('HTTP ' + x.statusCode + ' ' + b.slice(0, 600)));
});
r.on('error', (e) => console.log('ERR ' + e.message));
r.write(body); r.end();

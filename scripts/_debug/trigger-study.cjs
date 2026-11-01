const fs = require('fs');
const path = require('path');
const RL = 'E:/qq-bridge/';
const tok = fs.readFileSync(path.join(RL, 'state/console-token'), 'utf8').trim();
const reason = process.argv[2] || 'selfstudy';
fetch('http://127.0.0.1:3100/api/socialV2/wake', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-console-token': tok },
  body: JSON.stringify({ key: 'group:780075412', reason }),
}).then((r) => r.text()).then((x) => console.log('wake:', x.slice(0, 300))).catch((e) => console.log('ERR', e.message));
const fs = require('fs');
const tok = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const reason = process.argv[2] || 'selfstudy';
fetch('http://127.0.0.1:3100/api/socialV2/wake', { method:'POST', headers:{'x-console-token':tok,'content-type':'application/json'}, body: JSON.stringify({key:'group:780075412', reason}) })
  .then(r=>r.json()).then(j=>console.log(reason, JSON.stringify(j)))
  .catch(e=>console.log('ERR', e.message));
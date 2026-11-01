import fs from 'node:fs';
const s = JSON.parse(fs.readFileSync('E:/qq-bridge/state/sessions.json','utf8'));
console.log('SESSIONS', JSON.stringify(s, null, 1));
const log = fs.readFileSync('E:/qq-bridge/bridge.log','utf8').trim().split(String.fromCharCode(10)).slice(-30);
console.log('---LOG---'); console.log(log.join(String.fromCharCode(10)));

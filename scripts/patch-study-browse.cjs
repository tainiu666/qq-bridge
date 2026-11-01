const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studybrowse-' + Date.now(), s);
const A = "    if (reason === 'selfstudy') {";
const B = "    if (reason === 'selfstudyend') {";
const i = s.indexOf(A);
const j = s.indexOf(B);
if (i < 0 || j < 0 || j < i) { console.log('MISS anchors', i, j); process.exit(1); }
const block = fs.readFileSync('E:/qq-bridge/scripts/_debug/study-block-v2.txt', 'utf8');
s = s.slice(0, i) + block + s.slice(j);
fs.writeFileSync(p, s);
console.log('OK replaced study block len', block.length);

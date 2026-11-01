const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
const anchor = "  function sendToQQ(key, msg) {";
let src = fs.readFileSync(p, 'utf8');
if (src.includes('__qqSendGuarded')) { console.log('ALREADY'); process.exit(0); }
const ins = fs.readFileSync('E:/qq-bridge/scripts/_debug/qq-pace.txt', 'utf8');
const i = src.indexOf(anchor);
if (i < 0) { console.log('ANCHOR_NOT_FOUND'); process.exit(1); }
const bak = p + '.bak-qqpace-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(p, bak);
src = src.slice(0, i) + ins + src.slice(i);
fs.writeFileSync(p, src);
console.log('PATCHED', ins.length, 'backup', bak.split(/[\\\\/]/).pop());

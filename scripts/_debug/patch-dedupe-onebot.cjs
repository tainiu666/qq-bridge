const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const from = "    const plainMessage = stickerSplit.text;";
const to = "    const plainMessage = varyIfRepeated(kind + ':' + id, stickerSplit.text);";
if (s.includes(to)) { console.log('ALREADY'); process.exit(0); }
if (!s.includes(from)) { console.log('MISS'); process.exit(1); }
s = s.replace(from, to);
fs.writeFileSync(p, s);
console.log('PATCHED');

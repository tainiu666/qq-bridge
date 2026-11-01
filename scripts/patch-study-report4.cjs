const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyreport4-' + Date.now() + '.js', s);
let lines = s.split(NL);
let n = 0;
lines = lines.map((l) => {
  if (!l.includes('bot.sendPrivateMessage(ownerQQ,')) return l;
  n += 1;
  return l.replace(/bot\.sendPrivateMessage\(ownerQQ, ([^)]+)\)/, 'bot.sendPrivateMessage(ownerQQ, text($1))');
});
console.log('patched lines', n);
fs.writeFileSync(p, lines.join(NL));
console.log('DONE');
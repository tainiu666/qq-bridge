const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-robust-' + Date.now(), s);
const a1 = '            scrolls,';
const b1 = '            scrolls,' + String.fromCharCode(10) + '            profileUnique: true,';
if (s.includes('profileUnique: true')) console.log('SKIP profileUnique');
else if (s.includes(a1)) { s = s.replace(a1, b1); console.log('OK profileUnique'); }
else console.log('MISS scrolls anchor');
const a2 = 'Math.min(20, Number(body?.scrolls) || 6)';
if (s.includes(a2)) { s = s.replace(a2, 'Math.min(20, Number(body?.scrolls) || 8)'); console.log('OK scrolls default 8'); }
fs.writeFileSync(p, s);
console.log('DONE');
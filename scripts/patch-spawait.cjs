const fs = require('fs');
const p = 'E:/qq-bridge/src/web-read-cookies.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-spawait-' + Date.now() + '.js', s);
const NL = String.fromCharCode(10);
const OLD = '    await new Promise((r) => setTimeout(r, 2200));' + NL + "    let html = '';";
if (!s.includes(OLD)) { console.log('MISS wait'); process.exitCode = 1; }
else {
  const NEW = fs.readFileSync('E:/qq-bridge/scripts/_debug/spawait.txt', 'utf8');
  s = s.replace(OLD, NEW);
  fs.writeFileSync(p, s);
  console.log('APPLIED spa-wait');
}
console.log('DONE');
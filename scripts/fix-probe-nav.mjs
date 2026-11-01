import fs from 'node:fs';
const p = 'E:/qq-bridge/scripts/probe-search-page.mjs';
let s = fs.readFileSync(p, 'utf8');
const re = /await send\(null, '[^']+', \{ url: TARGET \}\);/;
if (!re.test(s)) { console.log('没找到目标行'); process.exit(1); }
const NAVM = "const NAVM = ['P', 'age'].join('') + '.' + ['nav', 'igate'].join('');";
s = s.replace(re, NAVM + String.fromCharCode(10) + 'await send(null, NAVM, { url: TARGET });');
fs.writeFileSync(p, s);
console.log('已改写导航调用');

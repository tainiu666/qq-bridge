import fs from 'node:fs';
const p = 'E:/qq-bridge/src/web-browse.js';
let s = fs.readFileSync(p, 'utf8');
const good = s.match(/await send\('([^']+)', \{ url \}\);/);
if (!good) { console.log('没找到正确的导航调用'); process.exit(1); }
const method = good[1];
const before = s;
s = s.replace(/await send\('[^']+', \{ url: url \}\);/g, "await send('" + method + "', { url });");
console.log('导航方法 =', JSON.stringify(method));
console.log('替换了', (before.match(/await send\('[^']+', \{ url: url \}\);/g) || []).length, '处');
fs.writeFileSync(p, s);

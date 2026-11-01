const fs = require('fs');
const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);
const D = 'E:/qq-bridge/scripts/_debug/';
const p = 'E:/qq-bridge/src/web-browse.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-regex-' + Date.now(), s);

// 1) 修被两层转义吃坏的正则
let n = 0;
function fix(from, to) {
  const parts = s.split(from);
  if (parts.length > 1) { n += parts.length - 1; s = parts.join(to); }
}
fix(BS + BS + 's+', BS + 's+');
fix(BS + BS + 'r?' + BS + BS + 'n', BS + 'r?' + BS + 'n');
fix(BS + BS + 'd' + BS + BS + 's.', BS + 'd' + BS + 's.');
console.log('regex fixed: ' + n);

// 2) 禁缓存
const cacheAnchor = "    await send('Page.enable', {});";
if (s.includes('setCacheDisabled')) console.log('SKIP cache');
else if (!s.includes(cacheAnchor)) console.log('MISS cache anchor');
else {
  s = s.replace(cacheAnchor, cacheAnchor + NL + fs.readFileSync(D + 'cache-line.txt', 'utf8'));
  console.log('OK cache disabled');
}

// 3) 唯一 profile
const profAnchor = "  const profileDir = stripNL(opts.profileDir || '');";
if (s.includes('profileUnique')) console.log('SKIP profile');
else if (!s.includes(profAnchor)) console.log('MISS profile anchor');
else {
  s = s.replace(profAnchor, fs.readFileSync(D + 'prof-line.txt', 'utf8'));
  console.log('OK profile unique');
}

// 4) 收尾清理
const closeAnchor = "    try { ws.close(); } catch {}";
if (s.includes('cleanProfile(')) console.log('SKIP cleanup');
else if (!s.includes(closeAnchor)) console.log('MISS close anchor');
else {
  s = s.replace(closeAnchor, closeAnchor + NL + fs.readFileSync(D + 'close-line.txt', 'utf8'));
  console.log('OK profile cleanup');
}

// 5) cleanProfile 函数 + fs import
if (!s.includes('function cleanProfile')) {
  s = s.replace('function rand(min, max)', fs.readFileSync(D + 'clean-profile.txt', 'utf8') + 'function rand(min, max)');
  console.log('OK cleanProfile fn');
}
if (!s.includes("import fs from 'node:fs';")) {
  s = s.replace("import net from 'node:net';", "import fs from 'node:fs';" + NL + "import net from 'node:net';");
  console.log('OK import fs');
}
fs.writeFileSync(p, s);
console.log('DONE');

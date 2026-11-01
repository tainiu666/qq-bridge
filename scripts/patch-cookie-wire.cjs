const fs = require('fs');
const parts = fs.readFileSync('E:/qq-bridge/scripts/_debug/cookie-wire.txt','utf8').split('=====SPLIT=====');
const [P1,P2,P3,P4] = parts;
function edit(file, pairs, tag) {
  let s = fs.readFileSync(file,'utf8');
  fs.writeFileSync(file + '.bak-cookie-' + Date.now() + '.js', s);
  let n = 0;
  for (const [from, to] of pairs) {
    if (!s.includes(from)) { console.log('MISS ' + tag + ' :: ' + from.slice(0, 60)); process.exitCode = 1; continue; }
    s = s.split(from).join(to); n += 1;
  }
  fs.writeFileSync(file, s);
  console.log('APPLIED ' + tag + ' x' + n);
}
edit('E:/qq-bridge/src/web-read.js', [
  ["import { safeFetch, validateFetchUrl } from './safe-fetch.js';", P1],
  ['      const res = await runDump(browser, target, { profileDir, timeoutMs: opts.timeoutMs || 35000 });', P2],
], 'web-read');
edit('E:/qq-bridge/src/bridge.js', [
  ["            profileDir: path.join(STATE_DIR, 'web-read-profile')", P3],
], 'bridge-webread');
// defaultCookiesFileFor 整函数替换：从函数头到下一个空行后的 function
let s = fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8');
const i1 = s.indexOf('  function defaultCookiesFileFor(rawUrl) {');
const i2 = s.indexOf('  function buildWakePromptV2(key, reason) {');
if (i1 === -1 || i2 === -1 || i2 <= i1) { console.log('MISS cookiefn'); process.exitCode = 1; }
else {
  s = s.slice(0, i1) + P4 + String.fromCharCode(10) + s.slice(i2);
  fs.writeFileSync('E:/qq-bridge/src/bridge.js', s);
  console.log('APPLIED cookiefn replaced ' + (i2 - i1) + ' chars');
}
console.log('DONE');
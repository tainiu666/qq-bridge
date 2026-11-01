const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
const blk = fs.readFileSync('E:/qq-bridge/scripts/_debug/study-block.txt', 'utf8');
const parts = blk.split('=====SPLIT=====');
const A = parts[0], B = parts[1], C = parts[2];
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studyrandom-' + Date.now() + '.js', s);
function rep(src, startMark, endMark, newText, tag) {
  const i1 = src.indexOf(startMark);
  const i2 = src.indexOf(endMark);
  if (i1 === -1 || i2 === -1 || i2 <= i1) { console.log('MISS ' + tag + ' i1=' + i1 + ' i2=' + i2); process.exitCode = 1; return src; }
  console.log('APPLIED ' + tag + ' replaced ' + (i2 - i1) + ' chars');
  return src.slice(0, i1) + newText + src.slice(i2);
}
s = rep(s, "    if (reason === 'selfstudy') {", "    if (reason === 'catchup') {", A, 'study-block');
s = rep(s, '  function notifyStudyStartV2(key, reason) {', '  const STUDY_SITE_HINTS = [', B, 'notify');
s = rep(s, '  function forwardStudyReportV2(key, text) {', '  function defaultCookiesFileFor(rawUrl) {', C, 'forward');
fs.writeFileSync(p, s);
console.log('DONE');
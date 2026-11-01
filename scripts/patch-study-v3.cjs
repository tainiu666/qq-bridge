const fs = require('fs');
const NL = String.fromCharCode(10);
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studyv3-' + Date.now(), s);
const A = "    if (reason === 'selfstudy') {";
const B = "    if (reason === 'selfstudyend') {";
const i = s.indexOf(A), j = s.indexOf(B);
if (i < 0 || j < 0 || j < i) { console.log('MISS'); process.exit(1); }
s = s.slice(0, i) + fs.readFileSync('E:/qq-bridge/scripts/_debug/study-block-v3.txt', 'utf8') + s.slice(j);
// 顺手去掉脏笔记：开场句不该写进永久笔记（她自己会用 qq_study_note 记真的）
const bad = "      try {" + NL + "        appendStudyNote({ topic: flat.slice(0, 24), note: flat.slice(0, 400), source: 'selfstudy', key });" + NL + "      } catch (e) { log('[studyreport] 记笔记失败:', e?.message ?? e); }" + NL;
if (s.includes(bad)) { s = s.split(bad).join(''); console.log('OK drop dirty note'); }
else console.log('SKIP dirty note (not found)');
fs.writeFileSync(p, s);
console.log('OK study v3');

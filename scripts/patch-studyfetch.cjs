const fs = require('fs');
const NL = String.fromCharCode(10);
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studyfetch-' + Date.now(), s);

const A0 = '  async function sendWakePromptV2(key, reason) {';
if (s.includes('prefetchStudyBrowseV2')) console.log('SKIP fn');
else { s = s.replace(A0, fs.readFileSync('E:/qq-bridge/scripts/_debug/studyfetch-fn.txt', 'utf8') + A0); console.log('OK fn'); }

const A1 = '    // 唤醒频率硬限制';
if (s.includes('await prefetchStudyBrowseV2(key)')) console.log('SKIP call');
else if (!s.includes(A1)) console.log('MISS call anchor');
else {
  const call = '    if (reason === \'selfstudy\' && Date.now() - studyFetchCache.at > 300000) {' + NL +
               '      try { await prefetchStudyBrowseV2(key); } catch (e) { log(\'[studyfetch] 唤醒前预取异常：\' + String((e && e.message) || e)); }' + NL +
               '    }' + NL;
  s = s.replace(A1, call + A1);
  console.log('OK call');
}

const A2 = "        '【看旧账】先调 qq_study_note(action=list)";
if (s.includes('studyFetchHintV2() +')) console.log('SKIP hint');
else if (!s.includes(A2)) console.log('MISS hint anchor');
else { s = s.replace(A2, '        studyFetchHintV2() + NL +' + NL + A2); console.log('OK hint'); }

fs.writeFileSync(p, s);
console.log('DONE');

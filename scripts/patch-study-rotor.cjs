const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyr -rotor-' + Date.now() + '.js'.replace(' ', ''), s);
// 1) 插入轮换函数（放在 forwardStudyReportV2 之前）
const anchor = '  // [studyreport] 自习结束只报一句';
if (!s.includes(anchor)) { console.log('ANCHOR_MISSING'); process.exit(1); }
const fn = [
  '  // [studyr oto r] 自习平台轮换，避免每轮都去同一个站'.replace(/ /g, ''),
  '  function nextStudyFocusV2() {',
  '    try {',
  "      const file = path.join(STATE_DIR, 'study-rotor.json');",
  '      let turn = 0;',
  '      let lastFocus = \'\';',
  '      try {',
  "        const j = JSON.parse(fs.readFileSync(file, 'utf8'));",
  '        turn = Number(j.turn || 0) || 0;',
  '        lastFocus = String(j.focus || \'\');',
  '      } catch {}',
  "      const pool = ['抖音', 'B站', '贴吧', '知乎', '小红书'];",
  '      const focus = pool[turn % pool.length];',
  "      fs.writeFileSync(file, JSON.stringify({ turn: turn + 1, focus, lastFocus, at: new Date().toISOString() }, null, 2));",
  '      return focus;',
  "    } catch { return ''; }",
  '  }',
  '',
  anchor,
].join(NL);
s = s.replace(anchor, fn);
console.log('rotor fn inserted');
// 2) selfstudy 分支注入优先平台
const rline = "      return toolNameLine + tokenLine + '【自习时间】' + key + '" + String.fromCharCode(92) + "n' +";
const key2 = "    if (reason === 'selfstudy') {";
const idx = s.indexOf(key2);
if (idx < 0) { console.log('BRANCH_MISSING'); process.exit(1); }
const after = idx + key2.length;
const inject = NL + "      const studyFocus = nextStudyFocusV2();";
s = s.slice(0, after) + inject + s.slice(after);
const reasonLine = "        '原因：现在是你的自习时段";
const rIdx = s.indexOf(reasonLine);
if (rIdx < 0) { console.log('REASON_MISSING'); process.exit(1); }
s = s.slice(0, rIdx) + "        '【本轮优先平台】' + studyFocus + '——先把这一站逛透，逛完还有时间再顺手看别的；不要每轮都只去同一个地方，也不要因为这一步就只搜标题不点开内容。' + String.fromCharCode(10) +" + NL + s.slice(rIdx);
fs.writeFileSync(p, s);
console.log('DONE');
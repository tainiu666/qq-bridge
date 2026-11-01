const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studysite-' + Date.now() + '.js', s);
let lines = s.split(NL);
const before = lines.length;
lines = lines.filter((l) => !l.includes('【报备·每轮必须做一次】'));
console.log('removed report line:', before - lines.length);
const idx = lines.findIndex((l) => l.includes("'【输出纪律】"));
if (idx >= 0) {
  lines.splice(idx, 0, "        '【输出格式】第一行固定写「站点：<今天主要逛的平台>」，例如「站点：B站、贴吧」；第二行起写你学到了什么。这一行是给爸爸报备用的，必须写。\\n' +");
  console.log('format line inserted at', idx + 1);
} else { console.log('DISC_MISSING'); }
const a = lines.findIndex((l) => l.includes('function forwardStudyReportV2'));
let done = false;
for (let i = a; i < a + 22; i += 1) {
  if (lines[i].includes('const sites = studySitesV2(body);')) {
    lines[i] = '      const declared = (body.match(/站点[:：]\\s*([^\\n]{1,40})/) || [])[1];' + NL +
      '      const sites = declared ? [String(declared).trim()] : studySitesV2(body);';
    done = true;
    break;
  }
}
console.log('sites patched:', done);
fs.writeFileSync(p, lines.join(NL));
console.log('DONE');
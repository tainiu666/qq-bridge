const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studyshortdecl-' + Date.now() + '.js', s);
const oldLine = "      const declared = (body.match(/站点[:：]\\s*([^\\n]{1,40})/) || [])[1];";
const newLine = [
  '      const rawDeclared = (body.match(/站点[:：]\\s*([^\\n]{1,60})/) || [])[1];',
  "      const declared = rawDeclared ? (String(rawDeclared).split(/[，。；、,;\\s（(]/).filter(Boolean)[0] || '').slice(0, 12) : '';",
].join(String.fromCharCode(10));
if (!s.includes(oldLine)) { console.log('LINE_MISSING'); console.log(JSON.stringify(s.split(String.fromCharCode(10)).filter(l=>l.includes('const declared')).slice(0,2))); process.exit(1); }
s = s.replace(oldLine, newLine);
fs.writeFileSync(p, s);
console.log('DONE');
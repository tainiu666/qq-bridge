const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyauto-' + Date.now() + '.js', s);
const anchor = "      const cut = body.length > 500 ? body.slice(0, 500) + '…' : body;";
if (!s.includes(anchor)) { console.log('ANCHOR_MISSING'); process.exit(1); }
const ins = [
  "      try {",
  "        const flat = body.replace(/\\s+/g, ' ');",
  "        appendStudyNote({ topic: flat.slice(0, 24), note: flat.slice(0, 400), source: 'selfstudy', key });",
  "        log('[studyreport] 已自动记笔记: ' + flat.slice(0, 40));",
  "      } catch (e) { log('[studyreport] 记笔记失败:', e?.message ?? e); }",
  anchor,
].join(NL);
s = s.replace(anchor, ins);
fs.writeFileSync(p, s);
console.log('DONE');
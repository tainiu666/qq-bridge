const fs = require('fs');
const p = 'E:/qq-bridge/src/mcp-snowluma-safe.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-browse-' + Date.now(), s);
const NL = String.fromCharCode(10);
const anchor = "server.tool(" + NL + "  'qq_watch_video',";
if (s.includes("'qq_browse'")) { console.log('SKIP already'); }
else if (!s.includes(anchor)) { console.log('MISS anchor'); process.exitCode = 1; }
else {
  const block = fs.readFileSync('E:/qq-bridge/scripts/_debug/qq-browse-tool.txt', 'utf8');
  s = s.replace(anchor, block + anchor);
  fs.writeFileSync(p, s);
  console.log('OK qq_browse inserted');
}
console.log('DONE');
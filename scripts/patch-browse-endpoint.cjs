const fs = require('fs');
const NB = String.fromCharCode(10);
function backup(p) { fs.writeFileSync(p + '.bak-browse-' + Date.now(), fs.readFileSync(p)); }

// 1) web-browse.js 追加提取器
const wb = 'E:/qq-bridge/src/web-browse.js';
let w = fs.readFileSync(wb, 'utf8');
if (w.includes('export function extractItems')) console.log('SKIP extract already');
else { w = w + NB + fs.readFileSync('E:/qq-bridge/scripts/_debug/extract.txt', 'utf8'); fs.writeFileSync(wb, w); console.log('OK extract appended'); }

// 2) bridge.js 三处改
const bp = 'E:/qq-bridge/src/bridge.js';
let b = fs.readFileSync(bp, 'utf8');
backup(bp);

const impFrom = "import { readPage } from './web-read.js';";
const impTo = "import { readPage, findBrowser } from './web-read.js';" + NB + "import { browseWithCookies, extractItems, itemsFromText } from './web-browse.js';";
if (!b.includes(impFrom)) { console.log('MISS import'); process.exitCode = 1; }
else { b = b.replace(impFrom, impTo); console.log('OK import'); }

const wlFrom = "            '/api/web/read',";
const wlTo = "            '/api/web/read'," + NB + "            '/api/web/browse',";
if (!b.includes(wlFrom)) { console.log('MISS whitelist'); process.exitCode = 1; }
else { b = b.replace(wlFrom, wlTo); console.log('OK whitelist'); }

const anchor = '        // ── 外链视频看画面：yt-dlp 取流 → ffmpeg 抽帧拼图 → 图片回给模型 ──────';
if (!b.includes(anchor)) { console.log('MISS anchor'); process.exitCode = 1; }
else if (b.includes('/api/web/browse"' ) && b.includes('真人式刷站')) { console.log('SKIP endpoint already'); }
else {
  const block = fs.readFileSync('E:/qq-bridge/scripts/_debug/browse-endpoint.txt', 'utf8');
  b = b.replace(anchor, block + anchor);
  console.log('OK endpoint');
}
fs.writeFileSync(bp, b);
console.log('DONE');
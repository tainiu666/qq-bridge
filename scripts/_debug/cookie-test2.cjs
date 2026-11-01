const fs = require('fs');
const tok = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const url = process.argv[2] || 'https://www.zhihu.com/question/19550225';
(async () => {
  const t0 = Date.now();
  const r = await fetch('http://127.0.0.1:3100/api/web/read', {
    method: 'POST', headers: { 'x-console-token': tok, 'content-type': 'application/json' },
    body: JSON.stringify({ url, maxChars: 4000 }),
  });
  const j = await r.json();
  console.log('secs=' + ((Date.now()-t0)/1000).toFixed(1) + ' ok=' + j.ok + ' via=' + j.via + ' chars=' + j.chars);
  console.log('note=' + String(j.note || j.error || '(none)').slice(0, 300));
  console.log('title=' + String(j.title || '').slice(0, 60));
  console.log('head=' + String(j.text || '').replace(/\s+/g, ' ').slice(0, 200));
})();
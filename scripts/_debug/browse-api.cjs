const fs = require('fs');
const tok = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const url = process.argv[2];
const scrolls = Number(process.argv[3] || 6);
(async () => {
  const t0 = Date.now();
  const r = await fetch('http://127.0.0.1:3100/api/web/browse', {
    method: 'POST', headers: { 'x-console-token': tok, 'content-type': 'application/json' },
    body: JSON.stringify({ url, scrolls }),
  });
  const j = await r.json();
  console.log('secs=' + ((Date.now()-t0)/1000).toFixed(1) + ' ok=' + j.ok + ' title=' + String(j.title||j.error||'').slice(0,60));
  console.log('apiCount=' + j.apiCount + ' items=' + ((j.items||[]).length) + ' shots=' + ((j.shots||[]).length));
  for (const it of (j.items||[]).slice(0, 8)) {
    let s = '  [' + it.site + '] ' + it.title;
    if (it.author) s += ' @' + it.author;
    if (it.like) s += ' 赞' + it.like;
    if (it.dur) s += ' ' + it.dur + 's';
    if (it.hot) s += ' 热' + it.hot;
    console.log(s.slice(0, 110));
  }
  if ((j.shots||[]).length) console.log('shot0=' + j.shots[0]);
})();
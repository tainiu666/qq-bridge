const fs = require('fs');
const tok = fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const targets = [
  ['知乎', 'https://www.zhihu.com/question/19550225'],
  ['贴吧', 'https://tieba.baidu.com/f?kw=%E6%B8%B8%E6%88%8F'],
  ['微博', 'https://weibo.com/hot/search'],
  ['小红书', 'https://www.xiaohongshu.com/search_result?keyword=%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6'],
  ['抖音', 'https://www.douyin.com/discover'],
];
(async () => {
  for (const [name, url] of targets) {
    const t0 = Date.now();
    try {
      const r = await fetch('http://127.0.0.1:3100/api/web/read', {
        method: 'POST',
        headers: { 'x-console-token': tok, 'content-type': 'application/json' },
        body: JSON.stringify({ url, maxChars: 6000 }),
      });
      const j = await r.json();
      const secs = ((Date.now()-t0)/1000).toFixed(1);
      if (j.ok) console.log('[' + name + '] OK ' + secs + 's via=' + j.via + ' chars=' + j.chars + ' title=' + String(j.title||'').slice(0,40));
      else console.log('[' + name + '] FAIL ' + secs + 's ' + String(j.error).slice(0,110));
      console.log('    ' + String(j.text || j.note || '').replace(/\s+/g, ' ').slice(0, 150));
    } catch (e) { console.log('[' + name + '] ERR ' + e.message); }
  }
})();
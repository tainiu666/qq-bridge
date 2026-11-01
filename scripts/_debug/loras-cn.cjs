
const fs=require('fs');
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
(async()=>{
 const r=await fetch('http://127.0.0.1:3100/api/loras/list',{headers:{'x-console-token':ct}});
 const j=await r.json();
 for(const l of j.loras) console.log([l.base, l.file, (l.topTags||[]).slice(0,3).join('/')].join(' | '));
})();


const fs=require('fs');
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
(async()=>{
 const r=await fetch('http://127.0.0.1:3100/api/sessions',{headers:{'x-console-token':ct}});
 const t=await r.text();
 console.log('status',r.status);
 console.log(t.slice(0,3000));
})();

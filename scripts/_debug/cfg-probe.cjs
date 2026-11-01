const fs=require('fs');const http=require('http');
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
function get(p){return new Promise(res=>{http.get({host:'127.0.0.1',port:3100,path:p,headers:{'x-console-token':ct}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res([r.statusCode,b]));}).on('error',e=>res([0,e.message]));});}
(async()=>{
 for(const p of ['/api/config','/api/voice/lib']){
  const [c,b]=await get(p); console.log(p,c,String(b).slice(0,600));
 }
})();

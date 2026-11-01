const fs=require('fs'),http=require('http');
const S='E:/qq-bridge/state/';
const ct=fs.readFileSync(S+'console-token','utf8').trim();
const sv2=JSON.parse(fs.readFileSync(S+'social-v2.json','utf8'));
const at=(sv2.conversations['group:780075412']||{}).agentToken||'';
const get=(p,h)=>new Promise((res)=>{
  const r=http.request({host:'127.0.0.1',port:3100,path:p,method:'GET',headers:h},(x)=>{
    let b='';x.on('data',c=>b+=c);x.on('end',()=>res({code:x.statusCode,body:b}));});
  r.on('error',e=>res({code:0,body:e.message}));r.end();
});
(async()=>{
  const a=await get('/api/sessions',{'x-console-token':ct});
  console.log('GET /api/sessions => '+a.code+'  '+String(a.body).replace(/\s+/g,' ').slice(0,180));
  const b=await get('/api/socialV2/prompt?key=group:780075412',{'x-agent-token':at,'x-console-token':ct});
  try{const j=JSON.parse(b.body);const role=j.role||{};
    console.log('GET /api/socialV2/prompt => '+b.code+'  role='+(role.name||'-')+' scope='+(role.scope||'-')+' hintLen='+String(role.hint||'').length);
    console.log('   hasAddressDiscipline='+(/称呼纪律/.test(String(role.hint||''))));
  }catch(e){console.log('prompt parse fail '+b.code+' '+String(b.body).slice(0,150));}
  const c=await get('/api/loras/list',{'x-console-token':ct});
  try{const j=JSON.parse(c.body);console.log('GET /api/loras/list => '+c.code+'  count='+j.count);}catch{console.log('loras => '+c.code);}
})();
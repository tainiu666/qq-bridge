
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const key='group:780075412';
const conv=st.conversations[key]||{};
const token=conv.agentToken||'';
const consoleTok=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
fetch('http://127.0.0.1:3100/api/socialV2/prompt?key='+encodeURIComponent(key),{headers:{'x-agent-token':token,'x-console-token':consoleTok,'authorization':'Bearer '+consoleTok}})
 .then(async r=>{const t=await r.text();let j={};try{j=JSON.parse(t)}catch{}
  console.log('status',r.status);
  if(j.role){console.log('name',j.role.name,'scope',j.role.scope,'hintLen',(j.role.hint||'').length);console.log('hintHead',(j.role.hint||'').slice(0,120));}
  else console.log('body',t.slice(0,200));})
 .catch(e=>console.log('ERR',e.message));

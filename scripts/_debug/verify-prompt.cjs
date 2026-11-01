
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const key='group:780075412';
const tok=st.conversations[key].agentToken;
const con=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
fetch('http://127.0.0.1:3100/api/socialV2/prompt?key='+encodeURIComponent(key),{headers:{'x-agent-token':tok,'x-console-token':con}})
 .then(r=>r.json()).then(j=>{const p=JSON.stringify(j);console.log('role=',JSON.stringify(j.role&&{name:j.role.name,scope:j.role.scope}||j.role));console.log('len=',p.length);console.log('hasAddressDiscipline=',p.includes('称呼纪律'));console.log('hasOwnerLine=',p.includes('管理员本人触发'));})
 .catch(e=>console.log('ERR',e.message));

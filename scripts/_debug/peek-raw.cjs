
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const c=st.conversations['group:780075412'];
const ms=(c.recentMessages||[]).slice(-6);
for(const m of ms){console.log(JSON.stringify({t:m.time?new Date(m.time).toLocaleTimeString('zh-CN',{hour12:false}):null,seq:m.seq,sender:m.sender,userId:m.userId,isOwner:m.isOwner,isSelf:m.isSelf,text:String(m.text||m.plain||'').slice(0,40)}));}

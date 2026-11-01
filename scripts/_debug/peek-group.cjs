const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const c=(st.conversations||{})['group:780075412']||{};
for(const m of (c.recentMessages||[]).slice(-10)){const t=m.time?new Date(m.time).toLocaleTimeString('zh-CN',{hour12:false}):'';console.log((m.isSelf?'[她]':'['+(m.sender||'?')+']')+' '+t+' '+String(m.text??m.plain??'').replace(/\s+/g,' ').slice(0,140));}

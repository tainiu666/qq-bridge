
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
for(const key of Object.keys(st.conversations||{})){
  const c=st.conversations[key];
  const ms=(c.recentMessages||[]).slice(-10);
  console.log('### '+key);
  for(const m of ms){const t=m.time?new Date(m.time).toLocaleTimeString('zh-CN',{hour12:false}):'?';console.log(t,(m.isSelf?'[她]':'['+(m.sender||'?')+']'),String(m.text||m.plain||'').slice(0,120).replace(/\n/g,' '));}
}
console.log('now',new Date().toLocaleTimeString('zh-CN',{hour12:false}));

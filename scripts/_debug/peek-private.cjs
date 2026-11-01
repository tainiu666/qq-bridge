const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const c=(st.conversations||{})['private:2861213709']||{};
const arr=(c.recentMessages||[]).slice(-12);
for(const m of arr){const t=m.time?new Date(m.time).toLocaleTimeString('zh-CN',{hour12:false}):'';console.log((m.isSelf?'[她]':'[你]')+' '+t+' '+String(m.text??m.plain??'').replace(/\s+/g,' ').slice(0,150));}

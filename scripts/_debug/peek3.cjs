
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const c=st.conversations['group:780075412'];
for(const m of (c.recentMessages||[]).slice(-4)){
  console.log('---');
  console.log('time',m.time, 'self',m.isSelf, 'sender',m.sender);
  console.log(String(m.text||m.plain||''));
}

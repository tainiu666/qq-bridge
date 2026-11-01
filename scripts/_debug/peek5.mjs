import fs from 'node:fs';
const st = JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const c = st.conversations['group:780075412'];
const msgs = (c.recentMessages||[]).slice(-8);
for (const m of msgs) console.log([m.seq, m.isSelf?'SELF':(m.isOwner?'OWNER':'GUEST'), m.sender, String(m.text||'').slice(0,40)].join(' | '));
console.log('lastWakeReason', c.lastWakeReason);

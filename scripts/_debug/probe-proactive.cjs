
const fs=require('fs');
const cfg=JSON.parse(fs.readFileSync('E:/qq-bridge/config.json','utf8'));
const s=cfg.socialV2||{};
console.log('cfg.socialV2.proactive =', JSON.stringify(s.proactive));
console.log('cfg.socialV2.wake =', JSON.stringify(s.wake).slice(0,400));
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
for(const [k,v] of Object.entries(st.conversations||{})){
  console.log('---', k);
  console.log('  mode=',v.mode,'wakeCount=',v.wakeCount,'lastWakeAt=',v.lastWakeAt,'unread=',v.unreadCount,'lastAiReplyAt=',v.lastAiReplyAt);
  console.log('  wakeConfig=', JSON.stringify(v.wakeConfig).slice(0,300));
  const last=(v.recentMessages||[]).slice(-6).map(m=>({t:new Date(m.time).toISOString().slice(11,19),who:m.isSelf?'self':(m.sender||''),own:m.isOwner,txt:String(m.text||'').slice(0,28)}));
  console.log('  last6=', JSON.stringify(last));
}

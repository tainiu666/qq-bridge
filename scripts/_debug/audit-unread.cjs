const fs=require('fs');
const j=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const cv=j.conversations||{};
for(const [k,v] of Object.entries(cv)){
  console.log('### '+k);
  const mk=(m)=>({seq:m.seq,sender:m.sender,userId:m.userId,isOwner:m.isOwner,isSelf:m.isSelf,text:String(m.text||'').replace(/\s+/g,' ').slice(0,50),time:m.time});
  console.log(' unread('+((v.unread||[]).length)+'):');
  for(const m of (v.unread||[]))console.log('   '+JSON.stringify(mk(m)));
  console.log(' recent('+((v.recentMessages||[]).length)+'):');
  for(const m of (v.recentMessages||[]))console.log('   '+JSON.stringify(mk(m)));
  console.log(' wakeConfig.modifiedAt='+(v.wakeConfig&&v.wakeConfig.modifiedAt||'-')+' mode='+(v.wakeConfig&&v.wakeConfig.mode));
  console.log('');
}
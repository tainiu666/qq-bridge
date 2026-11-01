
const fs=require('fs');
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const sv=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
(async()=>{
 const r=await fetch('http://127.0.0.1:3100/api/sessions',{headers:{'x-console-token':ct}});
 console.log('sessions', r.status, (await r.text()).replace(/\s+/g,' ').slice(0,400));
 for(const key of ['private:2861213709','group:780075412']){
   const tok=sv.conversations?.[key]?.agentToken;
   const p=await fetch('http://127.0.0.1:3100/api/socialV2/prompt?key='+encodeURIComponent(key),{headers:{'x-agent-token':tok||'','x-console-token':ct}});
   const j=await p.json().catch(()=>({}));
   const role=j.role||{};
   console.log(key, p.status, 'name=',role.name,'scope=',role.scope,'hintLen=',(role.hint||'').length,'hasPolite=',/人格全开|群友版微骚人格/.test(JSON.stringify(j)),'hasAddr=',/称呼纪律/.test(role.hint||''));
 }
})();

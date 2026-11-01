const fs=require('fs');
const s=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
for(const key of ['private:2861213709','group:780075412','group:780075412#guest']){
 const c=(s.conversations||{})[key]; if(!c){console.log(key,'(none)');continue;}
 const rs=(c.recentMessages||[]).slice(-6);
 console.log('--- '+key);
 for(const m of rs) console.log((m.isSelf?'[她]':'[他]')+' '+(m.text||'').replace(/\n/g,' / ').slice(0,130));
}

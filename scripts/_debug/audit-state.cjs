const fs=require('fs');
const S='E:/qq-bridge/state/';
const j=(f)=>{try{return JSON.parse(fs.readFileSync(S+f,'utf8'));}catch(e){return {__err:e.message};}};
const sess=j('sessions.json');
console.log('=== sessions.json ===');
const sm=(sess&&sess.sessions)||{};
for(const [k,v] of Object.entries(sm))console.log(k+' => '+(typeof v==='string'?v:JSON.stringify(v)));
const pol=(sess&&sess.sessionPolicies)||{};
console.log('sessionPolicies keys: '+Object.keys(pol).join(', ')||'(none)');
console.log('');
const sv2=j('social-v2.json');
console.log('=== social-v2.json conversations ===');
const cv=(sv2&&sv2.conversations)||{};
for(const [k,v] of Object.entries(cv)){
  console.log(k+'  sessionId='+(v.sessionId||'-')+'  unread='+((v.unread||[]).length)+'  recent='+((v.recentMessages||[]).length)+'  wake='+((v.wakeConfig&&v.wakeConfig.mode)||'-')+'  lastIn='+(v.lastIncomingAt?new Date(v.lastIncomingAt).toLocaleString():'-')+'  lastOut='+(v.lastOutgoingAt?new Date(v.lastOutgoingAt).toLocaleString():'-'));
}
console.log('paused='+sv2.paused);
console.log('top keys: '+Object.keys(sv2).join(', '));
console.log('');
console.log('=== 备份体积 ===');
const files=fs.readdirSync('E:/qq-bridge/src').filter(f=>f.includes('.bak-'));
let t=0;for(const f of files){try{t+=fs.statSync('E:/qq-bridge/src/'+f).size}catch{}}
console.log(files.length+' files, '+(t/1048576).toFixed(1)+' MB');
console.log('');
console.log('=== state 下备份 ===');
for(const d of fs.readdirSync(S)){if(!d.includes('.bak-'))continue;try{const s=fs.statSync(S+d);console.log(d+'  '+(s.isDirectory()?'dir':(s.size/1024).toFixed(1)+' KB'));}catch{}}
let st=0;for(const d of fs.readdirSync(S)){if(!d.includes('.bak-'))continue;try{st+=fs.statSync(S+d).size}catch{}}
console.log('state bak total '+(st/1048576).toFixed(2)+' MB');
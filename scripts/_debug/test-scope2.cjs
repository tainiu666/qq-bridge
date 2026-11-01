const fs=require('fs');
const src=fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8');
const h='  function scopeOwnerFor(key, reason) {';
const i=src.indexOf(h);
let j=src.indexOf('{',i),d=0,k=j;
for(;k<src.length;k++){const c=src[k];if(c==='{')d++;else if(c==='}'){d--;if(d===0){k++;break;}}}
const fnText=src.slice(i,k).trim();
const wakeReasonSeq=(reason)=>{const m=/@seq(\d+)$/.exec(String(reason??'').trim());if(!m)return null;const s=Number(m[1]);return Number.isSafeInteger(s)&&s>0?s:null;};
const findV2MessageBySeq=(st,seq)=>{if(!st)return null;for(const list of [st.unread,st.recentMessages]){const hit=(Array.isArray(list)?list:[]).find(m=>m&&m.seq===seq);if(hit)return hit;}return null;};
let CUR=null;
const getSocialV2State=()=>CUR;
const fn=new Function('getSocialV2State','wakeReasonSeq','findV2MessageBySeq','return '+fnText)(getSocialV2State,wakeReasonSeq,findV2MessageBySeq);
const mk=(isOwner,seq,isSelf)=>({isOwner,seq,isSelf:!!isSelf,text:'x'});
let pass=0,fail=0;
function T(name,st,reason,expect){CUR=st;let got;try{got=fn('group:780075412',reason);}catch(e){got='ERR:'+e.message;}const ok=got===expect;ok?pass++:fail++;console.log((ok?'PASS  ':'FAIL  ')+name+' => '+got+' (want '+expect+')');}
T('seq指向历史里的管理员消息',{unread:[mk(false,21)],recentMessages:[mk(true,20)]},'probability@seq20',true);
T('seq指向未读里的群友消息',{unread:[mk(false,21)],recentMessages:[mk(true,20)]},'probability@seq21',false);
T('群友插话-未读压过历史管理员',{unread:[mk(false,30),mk(false,31)],recentMessages:[mk(true,29)]},'probability',false);
T('管理员插话-未读压过历史群友',{unread:[mk(true,31)],recentMessages:[mk(false,30)]},'nameMention',true);
console.log('pass='+pass+' fail='+fail);
const fs=require('fs');
const src=fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8');
const h='  function scopeOwnerFor(key, reason) {';
const i=src.indexOf(h);
if(i<0){console.log('FN_NOT_FOUND');process.exit(1);}
let j=src.indexOf('{',i),d=0,k=j;
for(;k<src.length;k++){const c=src[k];if(c==='{')d++;else if(c==='}'){d--;if(d===0){k++;break;}}}
const fnText=src.slice(i,k).trim();
const wakeReasonSeq=(reason)=>{const m=/@seq(\d+)$/.exec(String(reason??'').trim());if(!m)return null;const s=Number(m[1]);return Number.isSafeInteger(s)&&s>0?s:null;};
const findV2MessageBySeq=(st,seq)=>((st.unread||[]).concat(st.recentMessages||[]).find(m=>m&&Number(m.seq)===seq))||null;
let CUR=null;
const getSocialV2State=()=>CUR;
const fn=new Function('getSocialV2State','wakeReasonSeq','findV2MessageBySeq','return '+fnText)(getSocialV2State,wakeReasonSeq,findV2MessageBySeq);
const mk=(isOwner,seq,isSelf)=>({isOwner,seq,isSelf:!!isSelf,text:'x'});
let pass=0,fail=0;
function T(name,st,reason,expect){CUR=st;let got;try{got=fn('group:780075412',reason);}catch(e){got='ERR:'+e.message;}const ok=got===expect;ok?pass++:fail++;console.log((ok?'PASS  ':'FAIL  ')+name+' => '+got+' (want '+expect+')');}
T('unread最新是群友',{unread:[mk(true,10),mk(false,11)],recentMessages:[]},'probability',false);
T('unread最新是管理员',{unread:[mk(false,10),mk(true,11)],recentMessages:[]},'probability',true);
T('unread空-历史最新群友',{unread:[],recentMessages:[mk(true,10),mk(false,12)]},'nameMention',false);
T('seq精确指管理员',{unread:[mk(false,20)],recentMessages:[mk(true,20)]},'probability@seq20',true);
T('自习恒群友',{unread:[mk(true,1)],recentMessages:[]},'selfstudy',false);
T('全是我自己发的',{unread:[mk(true,5,true)],recentMessages:[mk(true,4,true)]},'probability',false);
console.log('pass='+pass+' fail='+fail);
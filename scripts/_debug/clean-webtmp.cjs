const fs=require('fs'),path=require('path');
const base='E:/qq-bridge/state';
function size(p){let s=0;let l=[];try{l=fs.readdirSync(p,{withFileTypes:true});}catch{return 0;}
for(const e of l){const q=path.join(p,e.name);try{if(e.isDirectory())s+=size(q);else s+=fs.statSync(q).size;}catch{}}return s;}
let freed=0,removed=0;
for(const d of fs.readdirSync(base)){
  if(!/^web-browse-profile-[a-z0-9]+$/.test(d))continue;
  const p=path.join(base,d);
  const sz=size(p);
  try{fs.rmSync(p,{recursive:true,force:true,maxRetries:5,retryDelay:200});freed+=sz;removed++;console.log('DELETED '+(sz/1048576).toFixed(1)+' MB '+d);}
  catch(e){console.log('FAILED '+d+' :: '+e.message);}
}
let keep=0;
for(const d of fs.readdirSync(base)){if(/^web-(read|browse)-profile$/.test(d))keep+=size(path.join(base,d));}
console.log('---');
console.log('freed '+(freed/1048576).toFixed(1)+' MB / '+removed+' dirs');
console.log('kept  '+(keep/1048576).toFixed(1)+' MB (web-read-profile + web-browse-profile)');
const fs=require('fs'),path=require('path');
const base='E:/qq-bridge/state';
const dirs=fs.readdirSync(base).filter(n=>n.startsWith('web-'));
function size(p){let s=0;let list=[];try{list=fs.readdirSync(p,{withFileTypes:true});}catch{return 0;}
for(const e of list){const q=path.join(p,e.name);try{if(e.isDirectory())s+=size(q);else s+=fs.statSync(q).size;}catch{}}return s;}
let total=0;
for(const d of dirs){const p=path.join(base,d);let st={mtimeMs:0};try{st=fs.statSync(p);}catch{}const sz=size(p);total+=sz;
console.log((sz/1048576).toFixed(1)+' MB  '+new Date(st.mtimeMs).toISOString().slice(5,16).replace('T',' ')+'  '+d);}
console.log('TOTAL '+(total/1048576).toFixed(1)+' MB / '+dirs.length+' dirs');
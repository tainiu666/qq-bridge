const fs=require('fs');const p='E:/qq-bridge/state/study-notes.json';
try{const j=JSON.parse(fs.readFileSync(p,'utf8'));const arr=Array.isArray(j)?j:(j.notes||[]);
console.log('count',arr.length);
for(const n of arr.slice(-4)) console.log('-',(n.topic||'').slice(0,60),'|',(n.note||'').slice(0,120));}catch(e){console.log('ERR',e.message)}

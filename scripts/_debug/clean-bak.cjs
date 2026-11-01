const fs=require('fs'),path=require('path');
const dir='E:/qq-bridge/src';
const keep=3;
const files=fs.readdirSync(dir).filter(f=>f.includes('.bak-')).map(f=>({f,t:fs.statSync(path.join(dir,f)).mtimeMs})).sort((a,b)=>b.t-a.t);
let freed=0,n=0;
for(const x of files.slice(keep)){const p=path.join(dir,x.f);const s=fs.statSync(p).size;fs.unlinkSync(p);freed+=s;n++;}
console.log('deleted '+n+' bak files, freed '+(freed/1048576).toFixed(1)+' MB');
const rest=fs.readdirSync(dir).filter(f=>f.includes('.bak-')).map(f=>({f,t:fs.statSync(path.join(dir,f)).mtimeMs})).sort((a,b)=>b.t-a.t);
console.log('kept: '+rest.map(x=>x.f).join(', '));
const fs=require('fs'),path=require('path');
const SRC='E:/qq-bridge/src';
const files=fs.readdirSync(SRC).filter(f=>f.endsWith('.js')&&!f.includes('.bak-'));
const all={};
for(const f of files){all[f]=fs.readFileSync(path.join(SRC,f),'utf8');}
const blob=Object.values(all).join('\n');
const defs=[];
for(const f of files){
  const src=all[f];const lines=src.split('\n');
  lines.forEach((ln,i)=>{
    let m=ln.match(/^\s{0,4}(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/);
    if(m)defs.push({f,line:i+1,name:m[1],kind:'function'});
    else{
      m=ln.match(/^\s{0,4}const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/);
      if(m)defs.push({f,line:i+1,name:m[1],kind:'const-fn'});
    }
  });
}
const counts={};
for(const d of defs){
  if(!(d.name in counts)){
    let c=0;const re=new RegExp('\\b'+d.name.replace(/\$/g,'\\$')+'\\b','g');
    const mm=blob.match(re);c=mm?mm.length:0;
    counts[d.name]=c;
  }
}
const dead=defs.filter(d=>counts[d.name]<=1);
const seen=new Set();const out=[];
for(const d of dead){if(seen.has(d.name))continue;seen.add(d.name);out.push(d);}
console.log('=== 疑似死函数 ('+out.length+') ===');
for(const d of out.slice(0,60))console.log(d.f+':'+d.line+'  '+d.name+'  ['+d.kind+'] refs='+counts[d.name]);
console.log('');
const dup={};
for(const d of defs){dup[d.name]=(dup[d.name]||0)+1;}
const multi=Object.entries(dup).filter(([k,v])=>v>1);
console.log('=== 重名定义 ('+multi.length+') ===');
for(const [k,v] of multi){const where=defs.filter(d=>d.name===k).map(d=>d.f+':'+d.line).join(', ');console.log(k+' x'+v+'  @ '+where);}
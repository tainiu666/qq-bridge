
const fs=require('fs'),zlib=require('zlib');
const p=process.argv[2];
const buf=fs.readFileSync(p);
const MAGIC=Buffer.from([0x28,0xb5,0x2f,0xfd]);const idx=[];let i=0;
while(true){const k=buf.indexOf(MAGIC,i);if(k<0)break;idx.push(k);i=k+4;}
const parts=[];for(let n=0;n<idx.length;n++){const s=idx[n],e=n+1<idx.length?idx[n+1]:buf.length;try{parts.push(zlib.zstdDecompressSync(buf.subarray(s,e)))}catch{}}
const raw=Buffer.concat(parts).toString('utf8');
const lines=raw.split('\n').filter(Boolean);
let bad=[];let calls=0;
for(const l of lines){let o;try{o=JSON.parse(l)}catch{continue;}
  if(o.type==='tool/call'){calls++;const n=o.data&&o.data.name||'';
    if(n.includes('snowluna')||n.includes('snowluns'))bad.push({t:new Date(o.time).toLocaleTimeString('zh-CN',{hour12:false}),n});
  }
}
console.log('TOOLCALLS',calls,'BADNAME',bad.length);
for(const b of bad)console.log(' ',b.t,b.n);
const last=lines.slice(-14);
console.log('--- tail');
for(const l of last){let o;try{o=JSON.parse(l)}catch{continue;}
  const d=o.data||{};let s='';
  if(o.type==='tool/call')s=d.name+' '+String(d.arguments||'').slice(0,120);
  else if(o.type==='tool/result')s=JSON.stringify(d.message&&d.message.content||'').slice(0,220);
  else if(o.type==='assistant/message')s=(d.message&&d.message.content||[]).map(c=>c.type==='text'?c.text:(c.type==='tool-call'?'TOOL:'+c.toolName||c.name:'')).join('|').slice(0,200);
  else s=JSON.stringify(d).slice(0,120);
  console.log(new Date(o.time||0).toLocaleTimeString('zh-CN',{hour12:false}),'['+o.type+']',String(s).replace(/\n/g,' '));
}

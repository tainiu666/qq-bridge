
const fs=require('fs'),zlib=require('zlib');
const p=process.argv[2];
const buf=fs.readFileSync(p);
const MAGIC=Buffer.from([0x28,0xb5,0x2f,0xfd]);
const idx=[];
let i=0;
while(true){const k=buf.indexOf(MAGIC,i); if(k<0)break; idx.push(k); i=k+4;}
const parts=[];
for(let n=0;n<idx.length;n++){
  const start=idx[n], end=n+1<idx.length?idx[n+1]:buf.length;
  try{ parts.push(zlib.zstdDecompressSync(buf.subarray(start,end))); }catch(e){}
}
const raw=Buffer.concat(parts).toString('utf8');
const lines=raw.split('\n').filter(Boolean);
console.log('FRAMES',idx.length,'LINES',lines.length,'BYTES',raw.length);
for(const l of lines.slice(-45)){
  let o;try{o=JSON.parse(l)}catch{console.log('RAW',l.slice(0,150));continue;}
  const t=o.type||o.kind||'?';
  let s=o.text??o.message??o.content??o.delta??o;
  if(typeof s!=='string')s=JSON.stringify(s);
  console.log('['+t+']',s.replace(/\n/g,' ').slice(0,300));
}

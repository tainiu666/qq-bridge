
const fs=require('fs'),zlib=require('zlib');
const p=process.argv[2];
const raw=zlib.zstdDecompressSync(fs.readFileSync(p)).toString('utf8');
const lines=raw.split('\n').filter(Boolean);
console.log('LINES',lines.length,'BYTES',raw.length);
const tail=lines.slice(-60);
for(const l of tail){
  let o;try{o=JSON.parse(l)}catch{console.log('RAW',l.slice(0,120));continue;}
  const t=o.type||o.kind||Object.keys(o).slice(0,4).join(',');
  let s='';
  const pick=(x)=>typeof x==='string'?x:JSON.stringify(x);
  if(o.text)s=pick(o.text);
  else if(o.message)s=pick(o.message);
  else if(o.content)s=pick(o.content);
  else if(o.delta)s=pick(o.delta);
  else s=pick(o).slice(0,200);
  console.log('['+t+']',s.replace(/\n/g,' ').slice(0,300));
}

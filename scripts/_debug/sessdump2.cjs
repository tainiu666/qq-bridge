
const fs=require('fs'),zlib=require('zlib');
const p=process.argv[2];
const bufs=[];
const d=zlib.createZstdDecompress();
fs.createReadStream(p).pipe(d);
d.on('data',c=>bufs.push(c));
d.on('error',e=>{console.error('ERR',e.message);process.exit(1)});
d.on('end',()=>{
  const raw=Buffer.concat(bufs).toString('utf8');
  const lines=raw.split('\n').filter(Boolean);
  console.log('LINES',lines.length,'BYTES',raw.length);
  for(const l of lines.slice(-45)){
    let o;try{o=JSON.parse(l)}catch{console.log('RAW',l.slice(0,150));continue;}
    const t=o.type||o.kind||'?';
    let s=o.text??o.message??o.content??o.delta??o;
    if(typeof s!=='string')s=JSON.stringify(s);
    console.log('['+t+']',s.replace(/\n/g,' ').slice(0,320));
  }
});

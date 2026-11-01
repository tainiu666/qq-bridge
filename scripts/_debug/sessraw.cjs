
const fs=require('fs'),zlib=require('zlib');
const buf=fs.readFileSync(process.argv[2]);
const MAGIC=Buffer.from([0x28,0xb5,0x2f,0xfd]);const idx=[];let i=0;
while(true){const k=buf.indexOf(MAGIC,i);if(k<0)break;idx.push(k);i=k+4;}
const parts=[];for(let n=0;n<idx.length;n++){const s=idx[n],e=n+1<idx.length?idx[n+1]:buf.length;try{parts.push(zlib.zstdDecompressSync(buf.subarray(s,e)))}catch{}}
const lines=Buffer.concat(parts).toString('utf8').split('\n').filter(Boolean);
for(const l of lines.slice(-6))console.log(l.slice(0,1400),'\n');


const fs=require('fs'),zlib=require('zlib');
function load(p){const buf=fs.readFileSync(p);const M=Buffer.from([0x28,0xb5,0x2f,0xfd]);const idx=[];let i=0;
while(true){const k=buf.indexOf(M,i);if(k<0)break;idx.push(k);i=k+4;}
const parts=[];for(let n=0;n<idx.length;n++){const s=idx[n],e=n+1<idx.length?idx[n+1]:buf.length;try{parts.push(zlib.zstdDecompressSync(buf.subarray(s,e)))}catch{}}
return Buffer.concat(parts).toString('utf8').split('\n').filter(Boolean);}
const pat=new RegExp(process.argv[3]||'goal');
const lines=load(process.argv[2]);
let n=0;for(const l of lines){if(pat.test(l)){n++;if(n<=6)console.log(l.slice(0,300));}}
console.log('MATCH',n,'of',lines.length);

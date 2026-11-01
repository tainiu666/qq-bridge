const fs=require('fs');const http=require('http');
const key=process.argv[2]||'private:2861213709';
const reason=process.argv[3]||'voicelab';
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const body=JSON.stringify({key,reason});
const r=http.request({host:'127.0.0.1',port:3100,path:'/api/socialV2/wake',method:'POST',headers:{'content-type':'application/json','x-console-token':ct,'content-length':Buffer.byteLength(body)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>console.log('HTTP '+res.statusCode+' '+b.slice(0,400)));});
r.on('error',e=>console.log('ERR '+e.message));r.write(body);r.end();

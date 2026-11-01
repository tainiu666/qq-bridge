const fs=require('fs'),http=require('http');
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const body=JSON.stringify({key:'private:2861213709',reason:process.argv[2]||'atMention@seq1'});
const r=http.request({host:'127.0.0.1',port:3100,path:'/api/socialV2/wake',method:'POST',headers:{'content-type':'application/json','x-console-token':ct,'content-length':Buffer.byteLength(body)}},(x)=>{
  let b='';x.on('data',c=>b+=c);x.on('end',()=>console.log('HTTP '+x.statusCode+' '+b.slice(0,300)));});
r.on('error',e=>console.log('ERR '+e.message));r.write(body);r.end();

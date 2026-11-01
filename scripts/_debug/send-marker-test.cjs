const fs=require('fs');const http=require('http');
const key='private:2861213709';
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const tok=(st.conversations||{})[key]?.agentToken||'';
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
const msgs=process.argv.slice(2);
const body=JSON.stringify({key,messages:msgs,token:tok});
const r=http.request({host:'127.0.0.1',port:3100,path:'/api/socialV2/send',method:'POST',headers:{'content-type':'application/json','x-agent-token':tok,'x-console-token':ct,'content-length':Buffer.byteLength(body)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>console.log('HTTP '+res.statusCode+' '+b.slice(0,500)));});
r.on('error',e=>console.log('ERR '+e.message));r.write(body);r.end();

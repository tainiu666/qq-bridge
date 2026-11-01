const fs=require('fs');const http=require('http');
const key='private:2861213709';
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const conv=(st.conversations||{})[key]||{};
const tok=conv.agentToken||'';
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
console.log('tokenLen='+tok.length+' ctLen='+ct.length);
function call(payload){return new Promise(res=>{
 const body=JSON.stringify(payload);
 const r=http.request({host:'127.0.0.1',port:3100,path:'/api/socialV2/send-message',method:'POST',headers:{'content-type':'application/json','x-agent-token':tok,'x-console-token':ct,'content-length':Buffer.byteLength(body)}},x=>{let b='';x.on('data',c=>b+=c);x.on('end',()=>res({code:x.statusCode,len:b.length,body:b.slice(0,300)}));});
 r.on('error',e=>res({err:e.message}));r.write(body);r.end();});}
(async()=>{
 console.log('PLAIN', JSON.stringify(await call({key,token:tok,messages:['测试一句话']})));
 console.log('MARKER', JSON.stringify(await call({key,token:tok,messages:['[voice:测试语音]附带文字']})));
})();

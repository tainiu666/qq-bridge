const fs=require('fs');const http=require('http');
const key='private:2861213709';
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const tok=((st.conversations||{})[key]||{}).agentToken||'';
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
function call(payload,label){return new Promise(res=>{
 const body=JSON.stringify(payload);
 const r=http.request({host:'127.0.0.1',port:3100,path:'/api/socialV2/send-message',method:'POST',timeout:50000,headers:{'content-type':'application/json','x-agent-token':tok,'x-console-token':ct,'content-length':Buffer.byteLength(body)}},x=>{let b='';x.on('data',c=>b+=c);x.on('end',()=>{console.log(label,'code='+x.statusCode,'len='+b.length,'body='+b.slice(0,240));res();});});
 r.on('timeout',()=>{console.log(label,'TIMEOUT');r.destroy();res();});
 r.on('error',e=>{console.log(label,'ERR',e.message);res();});r.write(body);r.end();});}
(async()=>{
 console.log('tok len',tok.length,'ct len',ct.length);
 await call({key,token:tok,messages:['hello from probe']},'PLAIN');
 await new Promise(z=>setTimeout(z,3000));
 await call({key,token:tok,messages:['[voice:probe voice test]text part']},'MARKER');
})();

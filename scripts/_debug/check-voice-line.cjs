const fs=require('fs');const http=require('http');
const key=process.argv[2]||'private:2861213709';
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const tok=(st.conversations||{})[key]?.agentToken||'';
const ct=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
http.get({host:'127.0.0.1',port:3100,path:'/api/socialV2/prompt?key='+encodeURIComponent(key),headers:{'x-agent-token':tok,'x-console-token':ct}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{
  let s=b; try{const j=JSON.parse(b); s=JSON.stringify(j);}catch(e){}
  console.log('len='+s.length);
  console.log('has【语音】='+s.includes('【语音】'));
  console.log('has qq_send_voice text='+s.includes('本机中文女声'));
  const i=s.indexOf('【语音】');
  if(i>=0) console.log('SNIPPET: '+s.slice(i,i+180));
});}).on('error',e=>console.log('ERR '+e.message));

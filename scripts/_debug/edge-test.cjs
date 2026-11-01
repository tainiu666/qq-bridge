const {execFileSync}=require('child_process');
const fs=require('fs');const path=require('path');
const PY='F:/tts/venv/Scripts/python.exe';const text="主人～你听听现在这个声音，还那么像机器人吗？人家要是还不行，就上网找别人的声音，学给你听。";
const outDir='E:/qq-bridge/audio/tts';
fs.mkdirSync(outDir,{recursive:true});
const jobs=[['edge-xiaoxiao','zh-CN-XiaoxiaoNeural','+0%','+0Hz'],['edge-xiaoyi','zh-CN-XiaoyiNeural','+3%','+8Hz']];
const made=[];
for(const [name,voice,rate,pitch] of jobs){
  const out=path.join(outDir,name+'.mp3');
  execFileSync(PY,['-m','edge_tts','--voice',voice,'--rate',rate,'--pitch',pitch,'--text',text,'--write-media',out],{stdio:'pipe',timeout:90000});
  const sz=fs.statSync(out).size; made.push({name,out,sz}); console.log('OK',name,sz);
}
const cfg=JSON.parse(fs.readFileSync('E:/qq-bridge/config.json','utf8'));
const url=String((cfg.snowluma&&cfg.snowluma.httpUrl)||'http://127.0.0.1:3000').replace(/\/+$/,'');
const tok=(cfg.snowluma&&cfg.snowluma.accessToken)||'';
(async()=>{
 for(const m of made){
  const res=await fetch(url+'/send_private_msg',{method:'POST',headers:{'content-type':'application/json',...(tok?{authorization:'Bearer '+tok}:{})},body:JSON.stringify({user_id:2861213709,message:[{type:'record',data:{file:m.out}}]}),signal:AbortSignal.timeout(60000)});
  const b=await res.json().catch(()=>({}));
  console.log('SEND',m.name,res.status,b.status,b.retcode,(b.data&&b.data.message_id)||'');
 }
})();

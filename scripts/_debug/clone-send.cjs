const fs=require('fs');
const cfg=JSON.parse(fs.readFileSync('E:/qq-bridge/config.json','utf8'));
const url=String((cfg.snowluma&&cfg.snowluma.httpUrl)||'http://127.0.0.1:3000').replace(/\/+$/,'');
const tok=(cfg.snowluma&&cfg.snowluma.accessToken)||'';
const file=process.argv[2]||'F:/tts/refs/out1.wav';
(async()=>{
 const res=await fetch(url+'/send_private_msg',{method:'POST',headers:{'content-type':'application/json',...(tok?{authorization:'Bearer '+tok}:{})},body:JSON.stringify({user_id:2861213709,message:[{type:'record',data:{file}}]}),signal:AbortSignal.timeout(90000)});
 const b=await res.json().catch(()=>({}));
 console.log('SEND',res.status,b.status,b.retcode,(b.data&&b.data.message_id)||'',JSON.stringify(b).slice(0,200));
})();

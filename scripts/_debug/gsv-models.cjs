const https=require('https');
const url='https://www.modelscope.cn/api/v1/models/XXXXRT/GPT-SoVITS-Pretrained/repo/files?Revision=master&Recursive=true';
https.get(url,{timeout:30000},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{
 const j=JSON.parse(b); const files=(j.Data&&j.Data.Files||[]).filter(f=>f.Type==='blob');
 files.sort((a,b)=>b.Size-a.Size);
 let total=0; for(const f of files) total+=f.Size;
 console.log('files',files.length,'totalGB',(total/1073741824).toFixed(2));
 for(const f of files.slice(0,28)) console.log((f.Size/1048576).toFixed(1)+'MB',f.Path);
});}).on('error',e=>console.log('ERR',e.message));

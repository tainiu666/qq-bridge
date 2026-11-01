
const fs=require('fs');
const p='E:/qq-bridge/state/tool-calls.jsonl';
const raw=fs.readFileSync(p,'utf8').trim().split('\n');
for(const l of raw.slice(-8)){
  let o;try{o=JSON.parse(l)}catch{continue}
  console.log(o.time,o.type,o.tool,'ok='+o.ok, (o.error||'').slice(0,300));
  if(o.type==='call'&&o.tool==='edit_image')console.log('  args:',String(o.args).slice(0,400));
}

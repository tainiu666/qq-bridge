
const fs=require('fs');
const lines=fs.readFileSync('E:/qq-bridge/state/tool-calls.jsonl','utf8').trim().split('\n');
const out=[];
for(const l of lines){let j;try{j=JSON.parse(l)}catch{continue}
 const n=j.name||j.tool||'';
 if(/generate_image|edit_image|send_local_image|generate_video/.test(n)) out.push(j);
}
console.log('total image-tool records:',out.length);
for(const j of out.slice(-14)){
 const a=j.args||j.input||{};
 const s=JSON.stringify(a).slice(0,240);
 console.log('\n['+(j.time||j.at||'')+'] '+(j.name||j.tool)+' '+(j.ok===false?'FAIL':'')+'\n  args='+s);
 const r=j.result||j.output||'';
 if(typeof r==='string') console.log('  result='+r.slice(0,200));
 else if(r) console.log('  result='+JSON.stringify(r).slice(0,200));
}

import fs from 'node:fs';
import path from 'node:path';
import { compareReferences } from '../src/reference-compare.js';
import { transcriptCoverage } from '../src/voice-tune-select.js';

const batches=process.argv.slice(2);
if(new Set(batches).size!==batches.length||batches.length<2||batches.some(x=>!/^[-\w]+$/.test(x)))throw Error('参数为基准批次和候选批次');
const dir=b=>path.resolve('state/voice-tuning',b);
const read=(b,p)=>JSON.parse(fs.readFileSync(path.join(dir(b),p+'.json'),'utf8'));
const report={};
let html='<!doctype html><meta charset="utf-8"><title>大肥鱼参考音对照</title><style>body{font:16px system-ui;margin:3% auto;max-width:1060px;background:#faf9f4;color:#233544}section{display:flex;flex-wrap:wrap;gap:14px}article{padding:12px;background:white;border-radius:10px}audio{display:block;margin-top:6px}b{color:#077a67}</style><h1>大肥鱼 · 参考音对照</h1>前两句筛选，后两句留验。每条均为本地合成，点击播放。';
const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;');
for(const [name,title] of [['cute77','日常'],['cute77-soft','轻柔']]){
  const rows=[], recipes=new Map();
  let offset=0;
  for(const [index,b] of batches.entries()){
    for(const [i,j] of read(b,'manifest').entries()){
      if(j.name!==name)continue;
      if(!Number.isInteger(j.variant)||j.variant<0||(index===0)!==(j.variant===0))throw Error('批次不匹配');
      const variant=j.variant+offset;
      const recipe=JSON.stringify([b,j.main,j.prompt,j.aux,j.synth,j.fingerprint]);
      if(recipes.has(variant)&&recipes.get(variant)!==recipe)throw Error('组内配方不一致');
      recipes.set(variant,recipe);
      const base=rows.find(r=>!r.variant&&r.sentence===j.sentence);
      if(index&&['fingerprint','lang','profile','seed','text','synth'].some(k=>JSON.stringify(j[k])!==JSON.stringify(base[k])))throw Error('对照条件不同');
      const m=read(b,i+'.metrics');
      if(!fs.existsSync(path.join(dir(b),i+'.wav')))throw Error('缺少音频');
      rows.push({...j,variant,b,i,eres:m.eres,cam:m.cam,mos:m.mos,ok:m.ok===true&&read(b,i).ok===true,coverage:transcriptCoverage(j.text,m.heard)});
    }
    offset=Math.max(...recipes.keys());
  }
  if(!offset)throw Error('缺少候选 '+name);
  const result=compareReferences(rows);
  report[name]={...result,rows};
  console.log(name,result.nominee,result.selected);
  html+='<h2>'+title+' · '+(result.selected?'建议方案 '+result.selected:'保留原版')+'</h2>';
  
  html+='<table cellpadding="6"><tr><th>方案</th><th>ERes</th><th>CAM</th><th>预测音质</th><th>回读覆盖</th><th>逐句达标</th></tr>';
  for(const {variant,all:g} of result.groups){
    html+='<tr><td>'+(variant||'原版')+(variant===result.nominee?' · 入围':'')+'</td><td>'+g.eres.toFixed(3)+'</td><td>'+g.cam.toFixed(3)+'</td><td>'+g.mos.toFixed(3)+'</td><td>'+(100*g.coverage).toFixed(1)+'%</td><td>'+(g.eligible?'是':'否')+'</td></tr>';
  }
  html+='</table><p>逐句达标仅表示通过最低要求。入围方案还须通过与原版的对照。</p>';
  for(const g of result.groups)console.log(g.variant,g.train.eligible,g.validation.eligible,...['eres','cam','mos','coverage','score'].map(k=>g.all[k].toFixed(4)));
  for(let n=0;n<4;n++){
    const priority=r=>r.variant===0?0:r.variant===result.nominee?1:2;
    const items=rows.filter(r=>r.sentence===n).sort((a,b)=>priority(a)-priority(b));
    html+='<h3>'+esc(items[0].text)+'</h3><section>';
    for(const r of items)html+='<article>'+(r.variant?'方案 '+r.variant:'原版')+(result.selected===r.variant?' <b>✓ 建议</b>':'')+'<audio controls preload="none" src="../'+r.b+'/'+r.i+'.wav"></audio></article>';
    html+='</section>';
  }
}
const out=dir(batches.at(-1));
fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify(report,null,2));
fs.writeFileSync(path.join(out,'listen.html'),html);

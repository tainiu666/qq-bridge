// Compare complete batches; reject stale material before writing the independent tuning layer.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseRecipe, transcriptCoverage } from '../src/voice-tune-select.js';
import { tuneFingerprint } from '../src/voice-tune.js';
import { parseTuneRecipe } from '../src/voice-tune-recipe.js';
import { scoreTake } from '../src/voice-tune-score.js';

process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const write=(file,obj)=>{
  const temp=file+'.'+process.pid+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(obj,null,2),{flag:'wx'});
  fs.renameSync(temp,file);
};
const args=process.argv.slice(2);
const batches=args.filter(x=>!x.startsWith('--'));
if(!batches.length || batches.some(b=>!/^[a-zA-Z0-9_-]+$/.test(b)))throw Error('请指定批次');
const output=path.resolve('state/voice-tuning',batches[0]);
const receipt=path.join(output,'installed.json');
if(args.includes('--rollback')){
  if(args.includes('--apply'))throw Error('不能同时应用与撤回');
  if(!fs.existsSync(receipt))throw Error('本批没有部署记录');
  for(const {name,recipe,previous} of read(receipt)){
    if(!name || path.basename(name)!==name || ['.','..'].includes(name))throw Error('音色名称无效');
    const file=path.resolve('state/voices',name,'tuning.json');
    if(fs.existsSync(file)&&JSON.stringify(read(file))===JSON.stringify(recipe)){
      if(previous)write(file,previous);
      else fs.unlinkSync(file);
      console.log('已还原',name);
    }
  }
  fs.renameSync(receipt,receipt+'.rolled-back-'+Date.now());
  process.exit(0);
}
const t=read('config.json').socialV2.voice.tts;
const rows=[];
for(const batch of batches){
  const dir=path.resolve('state/voice-tuning',batch);
  for(const [i,j] of read(path.join(dir,'manifest.json')).entries()){
    const metrics=read(path.join(dir,i+'.metrics.json'));
    const review=read(path.join(dir,i+'.json'));
    const coverage=transcriptCoverage(j.text,metrics.heard);
    const row={...j,...metrics,coverage,ok:review.ok===true&&!review.skipped&&!review.degraded,batch,index:i};
    rows.push({...row,...scoreTake(row)});
  }
}
const results=[];
const changes=[];
for(const [name,samples] of Object.entries(Object.groupBy(rows,r=>r.name))){
  if(path.basename(name)!==name || name==='.' || name==='..') throw Error('音色名称无效');
  const dir=path.resolve('state/voices',name);
  const base=samples.filter(s=>s.variant===0).toSorted((a,b)=>a.sentence-b.sentence);
  const {lang,profile,fingerprint,synth,aux}=base[0];
  if(tuneFingerprint(dir,lang,profile,synth,aux,t.cloneBright?t.cloneBrightGain:null)!==fingerprint) throw Error('参考音已变化 '+name);
  if(samples.some(r=>r.fingerprint!==fingerprint || r.text!==base[r.sentence]?.text || r.seed!==base[r.sentence]?.seed ||
      r.lang!==lang || r.profile!==profile))throw Error('对照条件不一致');
  const decision=chooseRecipe(samples);
  const {selected}=decision;
  const picked=samples.find(r=>r.variant===selected);
  const recipe={version:1,fingerprint,lang,profile,synth:picked.synth,aux:picked.aux};
  if(!parseTuneRecipe(recipe,{fingerprint,lang,profile}))throw Error('配方无效 '+name);
  const file=path.join(dir,'tuning.json');
  const previous=fs.existsSync(file)?read(file):null;
  const current=JSON.stringify(previous)===JSON.stringify(recipe);
  if(selected && args.includes('--apply') && !current) {
    if(previous)throw Error('已有其他调优配方，请先撤回前一批 '+name);
    changes.push({name,recipe,previous});
  }
  results.push({name,profile,...decision,recipe:selected?recipe:null});
  console.log(name,'selected',selected);
  for(const {variant,all} of decision.groups)console.log(variant,all.eligible,...['eres','cam','mos','coverage','score'].map(k=>all[k].toFixed(4)));
}
write(path.join(output,'summary.json'),{batches,results,rows});
if(changes.length){
  if(fs.existsSync(receipt))throw Error('已有部署记录，请先撤回前一批');
  write(receipt,changes);
  for(const {name,recipe} of changes)write(path.resolve('state/voices',name,'tuning.json'),recipe);
}

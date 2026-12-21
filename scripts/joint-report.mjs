import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {shortlist,acceptJoint} from '../src/joint-select.js';
import {jointListen} from '../src/joint-listen.js';
import {transcriptCoverage} from '../src/voice-tune-select.js';

const [a,r,b,mode]=process.argv.slice(2);
const dir=batch=>{
  assert.match(batch,/^[\w-]+$/);
  return path.resolve('state/voice-tuning',batch);
};
const read=(batch,id)=>JSON.parse(fs.readFileSync(path.join(dir(batch),id+'.json'),'utf8'));
const output=(file,data)=>fs.writeFileSync(path.join(dir(b),file+'.json'),JSON.stringify(data,null,2),{flag:'wx'});
const screen=mode==='--screen';
const report={},nominees={},groups=[];
function load(batch,name,variant){
  return read(batch,'manifest').flatMap((j,i)=>{
    if(j.name!==name||variant!==undefined&&variant!==j.variant)return [];
    const m=read(batch,i+'.metrics');
    assert.ok(fs.statSync(path.join(dir(batch),i+'.wav')).size>2000);
    return [{...j,batch,i,url:'../'+batch+'/'+i+'.wav',ok:m.ok===true&&read(batch,i).ok===true,
      eres:m.eres,cam:m.cam,mos:m.mos,coverage:transcriptCoverage(j.text,m.heard)}];
  });
}
for(const [name,title] of [['cute77','日常 · 方案 6'],['cute77-soft','轻柔 · 方案 3']]){
  const train=[...load(a,name),...load(r,name)];
  const ranked=shortlist(train);
  assert.deepEqual(ranked.map(x=>x.variant).sort(),[1,2,3,4,5]);
  const winner=nominees[name]=ranked[0].variant;
  console.log(name,ranked.map(x=>[x.variant,x.passed,x.rank.toFixed(2)]));
  const original=load('refbase1221',name,0);
  const reference=name==='cute77'?load('refmain1221',name,1):load('reselect1221',name,3);
  if(!screen){
    original.push(...load('refcontrol1221',name,0));
    reference.push(...load('refcheck1221',name,1));
  }
  const validation=screen?[]:load(b,name);
  const tuned=train.filter(x=>x.variant===winner).concat(validation);
  assert.equal(reference.length,screen?4:8);
  assert.equal(original.length,reference.length);
  for(const x of [...train,...validation,...reference]){
    const idx=original.findIndex(o=>o.seed===x.seed);
    assert.ok(idx>=0);
    const ref=reference[idx];
    for(const k of ['seed','sentence','text','fingerprint','profile','lang']){
      assert.equal(x[k],original[idx][k]);
      assert.equal(x[k],ref[k]);
    }
    for(const k of ['main','aux','prompt'])assert.deepEqual(x[k],ref[k]);
    for(const file of [x.main,...x.aux]){
      assert.match(file,/^\d+\.wav$/);
      const audio=v=>fs.readFileSync(path.join(dir(v.batch),'scan',file));
      assert.ok(audio(x).equals(audio(reference[0])));
    }
    if(!reference.includes(x))assert.deepEqual(x.synth,train.find(y=>y.variant===x.variant).synth);
  }
  if(screen)continue;
  assert.equal(read(b,'nominees')[name],winner);
  assert.ok(validation.every(x=>x.variant===winner));
  const result=acceptJoint(original,reference,tuned);
  report[name]={winner,ranked,...result,rows:{original,reference,tuned}};
  console.log(result.reasons);
  groups.push({title,rows:original.map(({text,url},i)=>({text,original:url,reference:reference[i].url,tuned:tuned[i].url}))});
}
if(screen)output('nominees',nominees);
else{
  const html=jointListen(groups);
  assert.equal(new Set([...html.matchAll(/src="([^"]+wav)"/g)].map(m=>m[1])).size,48);
  fs.writeFileSync(path.join(dir(b),'listen.html'),html);
  fs.writeFileSync(path.join(dir(b),'summary.json'),JSON.stringify(report,null,2));
}

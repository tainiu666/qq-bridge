import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectReferences, referencePrompt } from '../src/voice-reference.js';
import { tuneFingerprint,applyTuning,variants } from '../src/voice-tune.js';
import { chooseRecipe,transcriptCoverage } from '../src/voice-tune-select.js';

test('声纹未提升、验证句漏读或缺样本时不能部署',()=>{
  const row={ok:true,cam:0.7,eres:0.75,coverage:1,mos:3};
  const rows=[0,1].flatMap(variant=>[0,1,2].map(sentence=>({...row,variant,sentence,eres:row.eres+0.04*variant})));
  assert.equal(chooseRecipe(rows).selected,1);
  assert.throws(()=>chooseRecipe(rows.slice(1)));
  rows[5].coverage=0.4;
  assert.equal(chooseRecipe(rows).selected,0);
  rows[5].coverage=1;
  rows[3].eres=0.6;
  assert.equal(chooseRecipe(rows).selected,0);
  rows[3].eres=0.8;
  rows[4].ok=false;
  assert.equal(chooseRecipe(rows).selected,0);
});

test('回读含平假名、片假名，简繁和标点不影响标准句，重复不加分',()=>{
  assert.equal(transcriptCoverage('今天阳光很好，我们','今天陽光很好我們！'),1);
  assert.equal(transcriptCoverage('刚刚看见一只小猫，等会儿吃饭','剛剛看見一隻小貓等會兒吃飯'),1);
  assert.equal(transcriptCoverage('こんにちは','さようなら'),0);
  assert.equal(transcriptCoverage('カナ','カナカナ'),0.5);
  assert.equal(referencePrompt('这是AD。','zh'),'这是诶迪。');
  assert.equal(referencePrompt('Hello ABC','en'),'Hello ABC');
});

test('配方按原始音色、档位、语言和辅助音生效，参考变化后回退',t=>{
  fs.mkdirSync('.tmp',{recursive:true});
  const dir=fs.mkdtempSync(path.resolve('.tmp/tune-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=name=>path.join(dir,name);
  fs.writeFileSync(file('ref.wav'),'one');
  fs.writeFileSync(file('aux1.wav'),Buffer.alloc(11000));
  const synth={temperature:1,speed_factor:1,top_k:12,top_p:0.95,repetition_penalty:1.1,text_split_method:'cut5'};
  const tc={cloneRef:file('ref.wav'),engine:'clone',clonePromptLang:'zh'};
  const aux=['aux1.wav'];
  const fingerprint=tuneFingerprint(dir,'zh','daily',synth,aux,null);
  const recipe={version:1,lang:'zh',profile:'daily',fingerprint,...variants(synth,aux)[2]};
  fs.writeFileSync(file('tuning.json'),JSON.stringify(recipe));
  function attempt(profile='daily',lang='zh') {
    const plan={synth:{...synth},meta:{profile}};
    const refs=selectReferences(dir,tc,lang,plan);
    const applied=applyTuning(dir,tc,lang,plan,refs);
    if(applied){
      assert.deepEqual(plan.synth,recipe.synth);
      assert.equal(refs.aux.length,0);
    }else assert.deepEqual(plan.synth,synth);
    return applied;
  }
  assert.ok(attempt());
  assert.equal(attempt('sad'),false);
  assert.equal(attempt('daily','ja'),false);
  fs.writeFileSync(file('ref.wav'),'two');
  assert.equal(attempt(),false);
});

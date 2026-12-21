// Local batch only. No QQ, original voice metadata and global settings stay intact.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { asciiRefPath } from '../src/voice-quality.js';
import { reviewVoiceAudio, trimVoiceSilence } from '../src/voice-review.js';
import { ensureCloneService, touchVoiceService } from '../src/voice-ensure.js';
import { selectReferences, referencePrompt } from '../src/voice-reference.js';
import { tuneFingerprint, variants } from '../src/voice-tune.js';

const root = fileURLToPath(new URL('../',import.meta.url));
process.chdir(root);
const read = file=>JSON.parse(fs.readFileSync(file,'utf8'));
const t=read('config.json').socialV2.voice.tts;
if(!['127.0.0.1','localhost','[::1]'].includes(new URL(t.cloneUrl).hostname)) throw Error('仅支持本地合成');
const out=path.resolve('state/voice-tuning',process.argv[2] || '');
if (!/^[a-zA-Z0-9_-]+$/.test(process.argv[2] || '')) throw Error('请指定批次名称');
fs.mkdirSync(out,{recursive:true});
const tests={
 zh:['今天阳光很好，我们一起出去走走吧。','你先等我一下，我马上就回来。','窗外的雨停了，我们去公园散步吧。'],
 ja:['今日はいい天気ですね。一緒に出かけましょう。','ちょっと待ってください。すぐに戻ります。','雨がやみました。公園に行きましょう。']
};
const jobs=[];
const joint=process.argv.includes('--joint');
const referenceTrial = joint || process.argv.includes('--references');
const selection = referenceTrial && fs.existsSync(path.join(out,'selection.json')) ? read(path.join(out,'selection.json')) : {};
if(referenceTrial) tests.zh=['今天的天气真好，我们出去走走吧。','你先喝点水，休息一会儿。','我刚刚在窗边看见一只小猫。','等你忙完了，我们再一起去吃饭吧。'];
const confirmReferences = referenceTrial && process.argv.includes('--confirm');
if(confirmReferences) tests.zh=['今天想吃什么，我陪你去看看。','你慢慢说，我在听呢。','外面有点冷，记得穿件外套。','下午一起去河边散散步，好不好？'];
const near=args=>args.filter(x=>x.startsWith('--near=')).flatMap(x=>x.slice(7).split(','));
const focus=near(process.argv);
for (const name of fs.readdirSync('state/voices')) {
  if(referenceTrial && !['cute77','cute77-soft'].includes(name)) continue;
  if(focus.length && !focus.includes(name)) continue;
  const dir=path.resolve('state/voices',name);
  if(!fs.existsSync(path.join(dir,'ref.wav'))) continue;
  const meta=read(path.join(dir,'ref.json'));
  const lang=meta.promptLang||meta.lang||'zh';
  const profile=Object.keys(t.profiles).find(k=>t.profiles[k].voice===name)||'daily';
  const {voice,...params}=t.profiles[profile];
  const synth={...params,...meta.synth};
  synth.speed_factor=Math.min(1.6,Math.max(0.7,synth.speed_factor*(meta.speedScale||1)));
  if(meta.textSplit) synth.text_split_method=meta.textSplit;
  const refs=selectReferences(root,{cloneRef:path.join(dir,'ref.wav'),clonePromptLang:lang},lang,{meta:{profile},synth});
  const aux=refs.aux.map(x=>path.basename(x));
  const fingerprint=tuneFingerprint(dir,lang,profile,synth,aux,t.cloneBright?t.cloneBrightGain:null);
  const choices=variants(synth,aux);
  let offset=0;
  if(referenceTrial){
    choices.splice(1);
    if(joint){
      const [ref,...extra]=selection[name]||[];
      if(!ref?.main || extra.length || !/^\d+\.wav$/.test(ref.main) || !ref.prompt || !Array.isArray(ref.aux))throw Error('需要一组固定参考');
      const grid=name==='cute77'
        ? [[0.82,9,0.86,1.18,0.96],[0.98,16,0.92,1.14,1.055],[0.89,11,0.88,1.16,0.99]]
        : [[0.94,14,0.88,1.16,0.96],[1.08,20,0.91,1.12,0.91],[0.84,10,0.86,1.18,1.01]];
      if(process.argv.includes('--joint-refine')||confirmReferences){
        grid.push(...(name==='cute77'
          ? [[1.01,17,0.92,1.2,1.025],[0.95,14,0.9,1.21,1.04]]
          : [[1.16,22,0.92,1.10,0.98],[1.02,18,0.90,1.15,1.045]]));
        if(!confirmReferences){grid.splice(0,3);offset=3;}
      }
      for(const [temperature,top_k,top_p,repetition_penalty,speed_factor] of grid){
        choices.push({main:ref.main,prompt:ref.prompt,aux:ref.aux,synth:{...synth,temperature,top_k,top_p,repetition_penalty,speed_factor}});
      }
    }else for(const alt of selection[name]||[])choices.push({...alt,synth});
    if(selection[name]){choices.shift();offset+=1;}
  } else if(focus.length){
    offset=4;
    choices.splice(0,choices.length,
      {synth:{...synth,temperature:synth.temperature-0.04,top_k:synth.top_k+2,top_p:0.93},aux},
      {synth:{...synth,temperature:synth.temperature+0.04,top_k:synth.top_k-2,repetition_penalty:1.16},aux:aux.slice(-1)});
  } else if (process.argv.includes('--refine')) {
    offset=3;
    choices.splice(0, choices.length, {
      synth:{...synth,temperature:1.04,top_k:18,top_p:0.92,repetition_penalty:1.12,
        text_split_method:'cut0',speed_factor:Math.round((0.5*synth.speed_factor+0.5)*1000)/1000},
      aux:aux.slice(0,1)
    });
  }
  const winner=joint && confirmReferences ? read(path.join(out,'nominees.json'))[name] : null;
  if(joint && confirmReferences && (!Number.isInteger(winner)||winner<1||winner>choices.length))throw Error('缺少初筛入围参数');
  for(const [sentence,text] of tests[lang].entries()) for(const [variant,choice] of choices.entries()) {
    if(winner && offset+variant!==winner)continue;
    jobs.push({name,lang,profile,fingerprint,variant:offset+variant,sentence,text,seed:(confirmReferences?8361:referenceTrial?7121:9137)+sentence,...choice});
  }
}
const manifest=path.join(out,'manifest.json');
if(fs.existsSync(manifest)&&JSON.stringify(read(manifest))!==JSON.stringify(jobs)) throw Error('素材或参数变化，请新开批次');
if(!fs.existsSync(manifest))fs.writeFileSync(manifest,JSON.stringify(jobs,null,2));
for(const [i,job] of jobs.entries()){
  const file=path.join(out,i+'.wav'), result=path.join(out,i+'.json');
  if(fs.existsSync(result)&&fs.existsSync(file))continue;
  const dir=path.resolve('state/voices',job.name);
  const ref=n=>{
    if(referenceTrial && /^\d+\.wav$/.test(n))return asciiRefPath(root,path.join(out,'scan',n));
    if(!/^(ref|aux[123])\.wav$/.test(n))throw Error('非法参考文件名');
    return asciiRefPath(root,path.join(dir,n));
  };
  const body={...job.synth,text:job.text,text_lang:job.lang,prompt_lang:job.lang,seed:job.seed,
    ref_audio_path:ref(job.main||'ref.wav'),prompt_text:referencePrompt(job.prompt||fs.readFileSync(path.join(dir,'ref.txt'),'utf8').trim(),job.lang),
    aux_ref_audio_paths:job.aux.map(ref),media_type:'wav',streaming_mode:false};
  try {
    await ensureCloneService(t);
    const r=await fetch(t.cloneUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
    if(!r.ok)throw Error('HTTP '+r.status+' '+(await r.text()).slice(0,120));
    const buf=Buffer.from(await r.arrayBuffer());
    if(buf.length<2000) throw Error('声音过短');
    touchVoiceService('auto-tune');
    fs.writeFileSync(file,buf);
    trimVoiceSilence(file);
    if(t.cloneBright)execFileSync(t.breathPython||'F:/tts/gsv/Scripts/python.exe',['scripts/voice-postprocess.py',file,'--out',file,'--seed','0','--bright','--bright-gain',String(t.cloneBrightGain??1.5)],{windowsHide:true,timeout:60000});
    const review=await reviewVoiceAudio(file,{text:job.text,lang:job.lang,cfg:t.review});
    fs.writeFileSync(result,JSON.stringify(review));
    console.log(i,job.name,job.sentence,job.variant,review.ok,review.score);
  } catch(e){console.error(i,job.name,e.message.slice(0,120));process.exitCode=1;break;}
}

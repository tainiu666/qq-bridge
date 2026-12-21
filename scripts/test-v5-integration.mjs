import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createVoiceSynthesis, applyVoiceProfile } from '../src/voice-synthesis.js';
import { speakerBaseline, voiceThresholds } from '../src/voice-reference.js';
import { chooseVoiceTake } from '../src/voice-candidates.js';
import { parseVoiceMarkers } from '../src/voice-marks.js';
import { assessSong, chooseSongTake } from '../src/song-takes.js';
import { mixSong } from '../src/song-mix.js';
import { songStages } from '../src/song-stages.js';
import { resolveFfmpeg } from '../src/ffmpeg-path.js';

function scratch(t) {
  fs.mkdirSync('.tmp', {recursive:true});
  const root = fs.mkdtempSync(path.resolve('.tmp/v5-test-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  return root;
}

test('换嗓后读取自己的参考文本、辅助音和缓存，声纹异步复核', async t => {
  const ROOT = scratch(t);
  const dir = path.join(ROOT,'state/voices/other');
  fs.mkdirSync(dir, { recursive:true });
  const put = (name, value) => fs.writeFileSync(path.join(dir,name),value);
  put('ref.wav', Buffer.alloc(14000));
  put('ref.txt','新嗓子');
  for (const i of [1,2,3]) put('aux'+i+'.wav', Buffer.alloc(14000));
  put('ref.json',JSON.stringify({promptLang:'zh', references:{'aux3.wav':{profile:'sweet'}}}));
  const tc = {enabled:true,engine:'clone',cloneTextLang:'zh',cloneRef:'default.wav',clonePrompt:'旧',cloneTimeoutMs:3000,keep:10};
  const noop = () => {};
  let calls = 0;
  const api = createVoiceSynthesis({
    ROOT, fs, path, process, ttsCfg:()=>tc, voiceCfg:()=>({dir:'audio',profiles:{sweet:{voice:'other'}}}),
    detectSpeechLang:()=> 'zh', log:noop, COMMON_VOICE_PHRASES:[],resolveReplyAudienceV2:()=>({}),
    resolveVoicePlan:()=>({meta:{},synth:{speed_factor:1}}), ttsReviewCfg:()=>({asrCoverage:false,retries:0,mosCheck:false}),
    probeReference:()=>({ok:true,duration:2}), ensureCloneService:noop, setVoiceIdleMinutes:noop, touchVoiceService:noop,
    asciiRefPath:(_,p)=>p,trimVoiceSilence:noop,reviewVoiceAudio:async()=>({ok:true,score:97}),
    speakerSimilarityEres:async()=>({ok:true,scores:[{score:0.8}]}),
    fetch:async(_,opts)=>{
      const b=JSON.parse(opts.body);
      assert.equal(b.prompt_text,'新嗓子');
      assert.equal(b.ref_audio_path,path.join(dir,'ref.wav'));
      assert.equal(path.basename(b.aux_ref_audio_paths[0]),'aux3.wav');
      calls++;
      return new Response(Buffer.alloc(16000));
    }
  });
  const say=()=>api.synthesizeVoiceForV2('你好',{profileOverride:'sweet'});
  assert.equal((await say()).cached,false);
  assert.equal((await say()).cached,true);
  put('aux3.wav',Buffer.alloc(14500));
  assert.equal((await say()).cached,false);
  put('ref.wav',Buffer.alloc(14500));
  assert.equal((await say()).cached,false);
  assert.equal(calls,3);
  assert.equal(tc.cloneRef,'default.wav');
});

test('六种新增档位与分语种校准',()=>{
  for(const name of ['coax','sad','angry','sleepy','excited','whisper']) {
    assert.match(JSON.stringify(parseVoiceMarkers('[voice:'+name+':你好]')),new RegExp(name));
    const plan={synth:{}};
    assert.equal(applyVoiceProfile(plan,{}, {profileOverride:name},'你好').name,name);
    assert.ok(plan.synth.speed_factor>0);
  }
  assert.deepEqual(voiceThresholds({minMos:2.8,languages:{ja:{minMos:3}},profiles:{sad:{minSpeakerSim:0.6}}},'ja','sad'),{minMos:3,minSpeakerSim:0.6});
});

test('复核不通过时选合格最高分，失败不发布缓存',async t=>{
  const outPath=path.join(scratch(t),'final.wav');
  let i=0;
  const args={outPath,body:{},policy:{},log:()=>{},render:(_,file)=>fs.writeFileSync(file,String(++i)),
    review:()=>({ok:true,score:80+i}),check:()=>({ok:i>1,reason:'低分'})};
  await chooseVoiceTake(args);
  assert.equal(fs.readFileSync(outPath,'utf8'),'3');
  fs.unlinkSync(outPath);
  await assert.rejects(chooseVoiceTake({...args, check:()=>({ok:false,reason:'低分'})}),{reviewBlocked:true});
  assert.deepEqual(fs.readdirSync(path.dirname(outPath)),[]);
});

test('音准、节奏、音色分别审核；局部修复通过后停止',async()=>{
  const good={ok:true,score:90,pass:true,metrics:{pitchHit:0.8,voicingIou:0.8,globalShiftCents:200}};
  const audit=(sim,metrics={})=>assessSong({...good,metrics:{...good.metrics,...metrics}},sim,{minScore:78,pitchShift:2});
  for(const r of [audit(null),audit(0.2),audit(0.9,{pitchHit:0.3}),audit(0.9,{voicingIou:0.3}),audit(0.9,{globalShiftCents:500})]) assert.equal(r.pass,false);
  let count=0;
  const chosen=await chooseSongTake({initial:'bad',voice:'fish',audit:f=>audit(f==='bad'?0.1:0.7),repair:()=> 'fixed',retry:()=>count++,original:()=>count++});
  assert.equal(chosen.produced,'fixed');
  assert.equal(chosen.voice,'fish');
  assert.equal(count,0);
});

test('合成双轨用真实 FFmpeg 混音，缓存只写入专用目录',async t=>{
  const work=scratch(t), FFMPEG=resolveFfmpeg();
  const run=(bin,args)=>execFileSync(bin,args,{windowsHide:true,stdio:'pipe'});
  const tone=(hz)=>{
    const file=path.join(work,hz+'.wav');
    run(FFMPEG,['-loglevel','error','-f','lavfi','-i','sine=frequency='+hz+':duration=2','-ar','44100','-ac','2',file]);
    return file;
  };
  const produced=tone(440),inst=tone(220);
  const stage=songStages(work,()=>{});
  let calls=0;
  const mix=()=>stage('test',{},[produced,inst],{audio:path.join(work,'hit.wav')},async()=>{
    calls++;
    const audio=await mixSong({work,produced,inst,FFMPEG,run,onLog:()=>{}});
    assert.equal(path.basename(audio),'mixed.wav');
    return {audio};
  });
  const first=await mix(),second=await mix();
  assert.equal(calls,1);
  assert.deepEqual(fs.readFileSync(first.audio),fs.readFileSync(second.audio));
  assert.ok(fs.existsSync(path.join(work,'state/sing-cache/v2')));
});

test('仅用通过验收的同模型结果建立基线，不混用备用模型',()=>{
  const sample={ok:true,speakerModel:'eres',similarity:0.75};
  assert.equal(speakerBaseline([sample,{...sample,ok:false},{...sample,speakerModel:'cam'}]),null);
  assert.deepEqual(speakerBaseline([sample,{...sample,similarity:0.81}]),{samples:2,low:0.75,high:0.81});
});

test('主工作区实际导入学嗓接口，选出带质量信息的参考段',async()=>{
  const {pickReferenceWindows}=await import('../src/voice-clone.js');
  const windows=pickReferenceWindows(Array.from({length:8},(_,i)=>({s:i*3,e:i*3+2.9,t:'今天又是晴朗的一天呀',spk:'A'})));
  assert.ok(windows.length>=1);
  assert.ok(windows[0].risks);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseVoiceMarkers } from '../src/voice-marks.js';
import { matchesOriginal } from '../src/song-source.js';
import { prepareOriginal } from '../src/original-song.js';
import { createSingOutbox, sendSongSegments, songAnnouncement } from '../src/sing-outbox.js';
import { resolveFfmpeg } from '../src/ffmpeg-path.js';

const track={title:'晴天',artist:'周杰伦',duration:121,url:'https://example.invalid/track'};
test('点歌、翻唱和语音互不混淆',()=>{
  const r=parseVoiceMarkers('来啦[play:晴天 周杰伦][点歌： 稻香 ][sing:测试][voice:你好]');
  assert.equal(r.text,'来啦');
  assert.deepEqual(r.songs,[{original:true,query:'晴天 周杰伦'},{original:true,query:'稻香'},'测试']);
  assert.equal(r.texts[0].text,'你好');
  assert.equal(parseVoiceMarkers('[play: ]').songs.length,0);
});
test('拒绝近似歌名、错误歌手、翻唱、试听和路径',async()=>{
  for(const q of ['晴天','周杰伦 晴天','晴天 周杰伦','周杰伦的晴天'])assert.ok(matchesOriginal(q,track));
  assert.ok(matchesOriginal('My Song Singer',{title:'My Song',artist:'Singer'}));
  for(const q of ['晴','晴天 其他歌手','周杰伦'])assert.ok(!matchesOriginal(q,track));
  for(const extra of [{fallback:true},{title:'晴天 (Live)'},{duration:30}])
    await assert.rejects(prepareOriginal('.','晴天',{resolve:async()=>({...track,...extra})}),/完整原曲/);
  for(const q of ['C:/a.wav','https://example.invalid','../a'])await assert.rejects(prepareOriginal('.',q),/用歌名/);
});
test('真实切分、顺序发送、未知回执不重发、清理以及缓存复用',async t=>{
  fs.mkdirSync('.tmp',{recursive:true});
  const root=fs.mkdtempSync(path.resolve('.tmp/play-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let downloads=0;
  const opts={resolve:async(q,o)=>{assert.ok(o.original);return track},download:async({out})=>{
    downloads++;
    execFileSync(resolveFfmpeg(),['-loglevel','error','-f','lavfi','-i','sine=frequency=220:duration=121','-ac','2',out]);
  }};
  const calls=[],notes=[],events=[];
  const queue=createSingOutbox({authorized:()=>true,render:()=>assert.fail('不应调用唱转'),
    play:(q,check)=>prepareOriginal(root,q,{...opts,check}),
    deliver:(key,info,assertAllowed)=>sendSongSegments(key,info,{assertAllowed,pause:async()=>{},reserve:()=>()=>{},
      send:async(k,name)=>{
        assert.ok(fs.existsSync(path.join(root,'audio',name)));
        calls.push(name);return calls.length===2?{sendStatus:'unconfirmed'}:{messageId:calls.length};
      }}),
    notify:async(k,msg)=>notes.push(msg),record:e=>events.push(e),log:()=>{}});
  queue.enqueue('private:test',parseVoiceMarkers('[点歌:晴天]').songs,{});
  await queue.idle();
  assert.equal(calls.length,3);
  assert.equal(new Set(calls).size,3);
  assert.equal(events[0].landed,2);
  assert.equal(events[0].unconfirmed,1);
  assert.match(notes[0],/晴天.*原唱：周杰伦.*3/);
  assert.match(notes[1],/未确认/);
  assert.deepEqual(fs.readdirSync(path.join(root,'audio')),[]);
  const again=await prepareOriginal(root,'晴天',opts);
  assert.equal(downloads,1);
  assert.ok(again.segments.every(s=>s.seconds<=60));
  assert.ok(Math.abs(again.segments.reduce((n,s)=>n+s.seconds,0)-121)<0.01);
  again.dispose();
});

test('下载后失效不发送，临时文件会释放',async()=>{
  let disposed=false;
  const queue=createSingOutbox({authorized:()=>true,play:async()=>{
    queue.clear();
    return {dispose:()=>{disposed=true}};
  },deliver:()=>assert.fail(),notify:()=>assert.fail(),log:()=>{},record:()=>{}});
  queue.enqueue('private:test',parseVoiceMarkers('[play:晴天]').songs,{});
  await queue.idle();
  assert.ok(disposed);
});

test('翻唱确认音源后立即报幕，每首只报一次，先于音频投递',async()=>{
  const order=[];
  const queue=createSingOutbox({authorized:()=>true,notify:async(k,text)=>order.push(text),
    render:async(source,announce)=>{
      await announce(track);
      await announce(track);
      order.push('唱转');
      return {source:track};
    },deliver:async()=>{ order.push('发音频');return {sent:[{}],landed:1,unconfirmed:0}; },
    log(){},record(){}});
  queue.enqueue('group:test',['晴天'],{});
  await queue.idle();
  assert.deepEqual(order,['我来翻唱《晴天》｜原唱：周杰伦，正在录啦～','唱转','发音频']);
});
test('未知原唱和近似音源不猜测，不发送路径、链接或嵌套标记',()=>{
  assert.match(songAnnouncement({title:'晴天'}),/晴天.*原唱：暂未识别/);
  assert.match(songAnnouncement({...track,fallback:true}),/音源歌手：周杰伦，原唱待确认/);
  for(const title of ['[play:晴天]','https://abc.invalid/x','C:/a.wav','/a.wav'])assert.ok(!songAnnouncement({title}).includes(title));
});

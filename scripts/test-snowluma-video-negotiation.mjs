import { test } from 'node:test';
import assert from 'node:assert/strict';
import { negotiateGroupVideo } from './snowluma-video-negotiation.mjs';

const params = { isGroup:true, label:'video', oidbCmd:4586, uploads:[{fileSource:{}}], uploadInfo:
  [0,100].map((subFileType,i)=>({subFileType,fileInfo:{fileHash:String(i).repeat(32)}})) };
function reply() {
  return { msgInfo:{msgInfoBody:params.uploadInfo.map((x,i)=>({index:{fileUuid:'secret'+i,info:{...x.fileInfo}}}))},
    subFileInfos:[{subType:100}] };
}
function run(first, second, opts = params) {
  const calls = [], logs = [];
  const result = negotiateGroupVideo(opts, async fast => {
    calls.push(fast);
    return fast ? first : second;
  }, {debug:(...args)=>logs.push(args)});
  return {calls,logs,result};
}
for (const [name,change] of Object.entries({
  '正常复用':()=>{}, '仅上传封面':r=>r.subFileInfos[0].uKey='secret',
  '完整上传':r=>{r.uKey='secret';r.subFileInfos[0].uKey='secret';},
  '可选封面信息省略':r=>{r.subFileInfos=[];r.msgInfo.msgInfoBody.pop();},
  '服务端不返回文件摘要':r=>delete r.msgInfo.msgInfoBody[0].index.info.fileHash
})) test(name+'保持原回包和单次申请',async()=>{
  const r=reply(); change(r);
  const {calls,result,logs}=run(r);
  assert.equal(await result,r);
  assert.deepEqual(calls,[true]);
  assert.doesNotMatch(JSON.stringify(logs),/secret|0{32}/);
});
for (const [name,change] of Object.entries({
  '主索引缺失':r=>r.msgInfo.msgInfoBody=[],
  '主文件不一致':r=>r.msgInfo.msgInfoBody[0].index.info.fileHash='a'.repeat(32),
  '封面索引缺失':r=>{r.subFileInfos[0].uKey='x';r.msgInfo.msgInfoBody.pop();},
  '封面摘要不一致':r=>{r.subFileInfos[0].uKey='x';r.msgInfo.msgInfoBody[1].index.info.fileHash='a'.repeat(32);},
  '封面顺序异常':r=>r.subFileInfos.unshift({subType:1,uKey:'x'})
})) test(name+'只重取一次，仍无效则停止',async()=>{
  const bad=reply(), good=reply(); change(bad);
  const a=run(bad,good);
  assert.equal(await a.result,good);
  assert.deepEqual(a.calls,[true,false]);
  const b=run(bad,bad);
  await assert.rejects(b.result,/response invalid/);
  assert.deepEqual(b.calls,[true,false]);
});
test('私聊和图片保持原路',async()=>{
  for(const opts of [{isGroup:false},{label:'image'},{oidbCmd:4585}]){
    const r={};const a=run(r,null,{...params,...opts});
    assert.equal(await a.result,r);assert.deepEqual(a.calls,[true]);assert.equal(a.logs.length,0);
  }
});
test('只有指纹不要求上传原始文件',async()=>{
  const a=run({},null,{...params,uploads:[{}]});
  await assert.rejects(a.result,/response invalid/);
  assert.deepEqual(a.calls,[true]);
});

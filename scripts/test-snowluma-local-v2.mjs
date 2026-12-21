import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveThumbnail, receiptShape, upgrade } from './snowluma-local-v2.mjs';
import { inspectGroupVideoUpload, negotiateGroupVideo } from './snowluma-video-negotiation.mjs';
import { normalizeOneBotReceipt } from '../src/message-delivery.js';
import { checkGroupMedia } from '../src/media/video-history.js';

const expected = [{fileInfo:{fileSize:333}},{subFileType:100,fileInfo:{}}];
const thumb = {subType:100,uKey:'thumb'};
const other = {subType:200,uKey:'other'};
const build = subs => ({subFileInfos:subs,msgInfo:{msgInfoBody:[{index:{fileUuid:'video',info:{fileSize:333}}},{index:{fileUuid:'cover',subType:100}}]}});
for (const [name,subs,issue,key] of [
  ['按类型匹配',[other,thumb],'','thumb'],['缓存无封面',[],'',undefined],
  ['唯一无类型兼容',[{uKey:'legacy'}],'','legacy'],['未知上传槽',[other],'unknown-thumb-slot'],
  ['重复槽',[thumb,thumb],'duplicate-thumb-slot'],['缓存槽在后',[other,{subType:100}],'',undefined]
]) test(name,()=>{
  const raw=build(subs), {resolved,issue:actual}=resolveThumbnail(raw,expected);
  assert.equal(actual,issue);
  if(!issue) assert.equal(resolved.subFileInfos[0]?.uKey,key);
  assert.equal(resolved.msgInfo,raw.msgInfo);
  assert.deepEqual(raw.subFileInfos,subs);
});
test('主视频与封面不得共用上传 ID',()=>{
  const raw=build([thumb]);raw.msgInfo.msgInfoBody[1].index.fileUuid='video';
  assert.equal(resolveThumbnail(raw,expected).issue,'shared-thumb-id');
});
test('索引类型不符',()=>{
  const raw=build([thumb]);raw.msgInfo.msgInfoBody[1].index.subType=200;
  assert.equal(resolveThumbnail(raw,expected).issue,'wrong-thumb-index');
});
test('大小仅在两端有值时比较',()=>{
  const raw=build([thumb]);raw.msgInfo.msgInfoBody[0].index.info.fileSize=334;
  assert.equal(resolveThumbnail(raw,expected).issue,'main-size-mismatch');
  delete raw.msgInfo.msgInfoBody[0].index.info.fileSize;
  assert.equal(resolveThumbnail(raw,expected).issue,'');
});
test('不记正文、账号、资源字段值',()=>{
  const r={errMsg:'secret',[Symbol.for('snowluma.proton.unknownFields')]:{fields:[{fieldNumber:16,wireType:2,totalByteLength:8,value:'secret'}]}};
  assert.deepEqual(receiptShape(r,[{type:'video',url:'secret'}]),{kind:'video',detail:true,missing:true,unknown:[[16,2,8]]});
});
const original = [inspectGroupVideoUpload,negotiateGroupVideo].join('\n')+
`\nfunction send(response,elements,log$27){
const seq = response.groupSequence ?? 0;
if (!seq) {
throw new Error("group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying");
}
return seq;
}`;
const api = new Function(upgrade(original)+';return {send,negotiateGroupVideo}')();
test('重取一次后使用正确封面',async()=>{
  const calls=[];
  const value=await api.negotiateGroupVideo({isGroup:true,label:'video',oidbCmd:4586,uploads:[{fileSource:{}}],uploadInfo:expected},
    async fast=>{calls.push(fast);return build(fast?[other]:[other,thumb])},{debug(){}});
  assert.deepEqual(calls,[true,false]);assert.equal(value.subFileInfos[0],thumb);
});
test('服务器附加状态不触发自动重发，正常序号不变',async()=>{
  assert.equal(api.send({groupSequence:123},[],{}),123);
  let wording;
  try {api.send({reviewResult:1},[],{});}catch(e){wording=e.message;}
  const delivery=normalizeOneBotReceipt({ok:true},{status:'failed',retcode:100,wording});
  assert.equal(delivery.status,'unconfirmed');
  const rows=[1,2].map(n=>({user_id:2,message_type:'group',group_id:123,time:n===1?990:1004,message_seq:n,message_id:n}));
  const answer=await checkGroupMedia({delivery,read:async()=>rows,started:1000000,ended:1001000,group:123,self:1,media:'video',guard(){},delay:async()=>{}});
  assert.equal(answer,'unknown');
});

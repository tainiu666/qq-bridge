import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {operate,currentOperation} from './ops-control.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
function fixture(t){
  const dir=path.join(here,'../.tmp');fs.mkdirSync(dir,{recursive:true});
  const root=fs.mkdtempSync(path.join(dir,'ops-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
test('停止取消启动超时写入失败终态并只清理自己的取消标记',async t=>{
  const root=fixture(t);
  const ready=Promise.withResolvers(), finish=Promise.withResolvers();
  const start=operate(root,'start','original',async()=>{
    ready.resolve();
    await finish.promise;
    return {result:'ok',detail:'late'};
  });
  await ready.promise;
  try {
    const acks=[];let stopRan=0;
    const codeStop=await operate(root,'stop','cancel-timeout',async()=>{stopRan++;return {result:'ok',detail:'x'}},m=>acks.push(m),{cancelWaitMs:15});
    assert.equal(acks.length,1);assert.equal(acks[0].ok,true);
    assert.equal(stopRan,0);
    assert.equal(codeStop,1);
    assert.equal(currentOperation(root).attempt,'original');
    assert.equal(currentOperation(root).running,true);
    const op=JSON.parse(fs.readFileSync(path.join(root,'state','ops-history.jsonl'),'utf8'));
    assert.equal(op.action,'stop');assert.equal(op.attempt,'cancel-timeout');
    assert.equal(op.phase,'done');assert.equal(op.result,'failed');assert.equal(op.running,false);
    assert.match(op.detail,/取消启动超时/);
    assert.equal(fs.existsSync(path.join(root,'state','ops-cancel.json')),false);
  } finally {
    finish.resolve();
    assert.equal(await start,0);
  }
});

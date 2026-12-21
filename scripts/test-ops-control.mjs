import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {operate,currentOperation,atomic,launchAction} from './ops-control.mjs';
import {computeServiceHealth,PAGE_HTML} from './console-ui.mjs';
import {probeDshBaseUrl} from '../src/dsh-client.js';
const here=path.dirname(fileURLToPath(import.meta.url));
function fixture(t){
  const dir=path.join(here,'../.tmp');fs.mkdirSync(dir,{recursive:true});
  const root=fs.mkdtempSync(path.join(dir,'ops-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
test('不同进程并发只接受一个动作，关闭可取消启动后接管',async t=>{
  const root=fixture(t);
  const code="import {operate} from './ops-control.mjs';import {setTimeout as delay} from 'node:timers/promises';process.exitCode=await operate(process.argv[1],'start','original',async ctx=>{for(let i=0;i<150&&!ctx.cancelled();i++)await delay(50);return {result:ctx.cancelled()?'failed':'ok'}},m=>process.send(m))";
  const child=spawn(process.execPath,['--input-type=module','-e',code,root],{cwd:here,stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
  const exit=once(child,'exit');t.after(()=>{if(child.exitCode===null)child.kill()});
  assert.equal((await once(child,'message'))[0].ok,true);
  let n=0;
  const work=async()=>{n++;return {result:'ok',detail:'done'}};
  for(const action of ['restart','restartFull','start','dshRestart'])assert.equal(await operate(root,action,'b',work),3);
  assert.equal(n,0);
  assert.equal(await operate(root,'stop','c',work),0);
  assert.equal((await exit)[0],1);
  assert.equal(n,1);assert.equal(currentOperation(root).attempt,'c');
  assert.equal(currentOperation(root).running,false);
});
test('丢失回执、无效动作、无法落盘均不能假报成功',async t=>{
  const root=fixture(t);
  fs.mkdirSync(path.join(root,'state'));
  atomic(root,'ops-current.json',{running:true,pid:-1});
  assert.equal(currentOperation(root).result,'failed');
  assert.equal((await launchAction(root,'unknown','a')).ok,false);
  fs.mkdirSync(path.join(root,'state','ops-history.jsonl'));
  const blocked=path.join(root,'invalid');fs.writeFileSync(blocked,'x');
  await assert.rejects(operate(blocked,'start','x',async()=>assert.fail()));
});
test('健康评价区分停止、守护缺失、暂停',()=>{
  const bridge={reachable:true,dshReady:true,connected:true,accountOnline:true};
  assert.equal(computeServiceHealth({bridge,procs:{guard:0}}).overall,'bad');
  assert.notEqual(computeServiceHealth({bridge,procs:{guard:1},desktop:{paused:true,at:Date.now()}}).overall,'ok');
  assert.equal(computeServiceHealth({bridge:{reachable:false},procs:{qq:2,guard:0,bridge:0},operation:{action:'stop',result:'ok'}}).overall,'stopped');
});
test('宣传文案或运维页不能被识别为 DSH 服务',async t=>{
  let body=PAGE_HTML;
  t.mock.method(globalThis,'fetch',async()=>new Response(body));
  assert.equal(await probeDshBaseUrl('http://127.0.0.1:1234'),false);
  body='dsh web authentication required';
  assert.equal(await probeDshBaseUrl('http://127.0.0.1:1234'),true);
});

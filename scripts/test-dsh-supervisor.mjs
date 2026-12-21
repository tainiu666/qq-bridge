import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createSupervisor} from './dsh-supervisor.mjs';
import {SERVICES,verifyServiceStart,classifyResult} from './restart-all.mjs';
import {fullRestart,PAGE_HTML} from './console-ui.mjs';

function fixture(){
  const f={id:0,ok:false,launches:0,t:0};
  f.poll=createSupervisor({
    pid:async()=>f.id,ready:async()=>f.ok,observe:(id,fn)=>{f.exit=fn;},
    launch:async()=>{f.launches++;if(f.fail)throw Error('exe missing');},
    now:()=>f.t,log:()=>{}
  });
  return f;
}
test('已有进程等待接口，不杀或重复拉起',async()=>{
  const f=fixture(); f.id=10;
  assert.equal((await f.poll({request:true})).status,'waiting');
  f.ok=true;
  assert.equal((await f.poll()).status,'ready');
  assert.equal(f.launches,0);
});
test('初次启动和三次重试后熔断，明确启动可恢复',async()=>{
  for (const fail of [false,true]){
    const f=fixture(); f.fail=fail;
    for(let i=0;i<10;i++) {await f.poll();f.t+=60000;}
    assert.equal(f.launches,4);
    assert.equal((await f.poll()).status,'failed');
    await f.poll({request:true});
    assert.equal(f.launches,5);
  }
});
test('正常退出暂停，异常退出补拉，启动即退不视为手动退出',async()=>{
  for (const [ok,code,expected] of [[true,0,'paused'],[true,1,'starting'],[false,0,'starting']]){
    const f=fixture();f.id=10;f.ok=ok;await f.poll();f.exit(code);f.id=0;
    assert.equal((await f.poll()).status,expected);
    if(expected==='paused') {
      await f.poll();assert.equal(f.launches,0);
      await f.poll({request:true});assert.equal(f.launches,1);
    }
  }
});
test('停止阶段和重叠轮询不会补拉两次',async()=>{
  const f=fixture();await f.poll({stopping:true});assert.equal(f.launches,0);
  await Promise.all([f.poll(),f.poll(),f.poll()]);await f.poll();
  assert.equal(f.launches,1);
});
test('连续两次通过才就绪，单次短暂就绪必须降级',async()=>{
  const svc={...SERVICES.find(s=>s.key==='dsh'),timeoutMs:6000};
  async function check(flags) {
    let t=0;
    return verifyServiceStart(svc,{now:()=>t,wait:async ms=>{t+=ms;},probe:()=>flags.shift()});
  }
  const bad=await check([false,true,false,true]);
  assert.equal(classifyResult([{...svc,...bad}]),'degraded');
  assert.equal((await check([false,true,true])).start,'ready');
});
test('完整重启独立传参，安全重启不复用全量标志',async()=>{
  let args;
  const reply=await fullRestart('a-test-1234',(_,a)=>{
    args=a;const child=new EventEmitter();child.unref=()=>{};
    queueMicrotask(()=>child.emit('message',{ok:true,attempt:'a-test-1234'}));return child;
  });
  assert.equal(reply.attempt,'a-test-1234');
  assert.deepEqual(args.slice(1),['--trigger=console','--with-dsh','--attempt=a-test-1234']);
  assert.match(PAGE_HTML,/btnRestartFull/);
  assert.match(PAGE_HTML,/DSH 任务都会中断/);
});

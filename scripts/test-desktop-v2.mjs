import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  createSupervisor,writeSupervisorState,requestPause,requestDesktop,desktopActivation
} from './dsh-supervisor.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const tmpRoot=path.join(here,'..','.dispatch-tmp');

function tempRoot(prefix){
  fs.mkdirSync(tmpRoot,{recursive:true});
  return fs.mkdtempSync(path.join(tmpRoot,prefix));
}

function fixture(extra={}){
  const f={id:0,ok:false,launches:0,t:0,reports:[],diagnoses:[],logs:[]};
  f.poll=createSupervisor({
    pid:async()=>f.id,ready:async()=>f.ok,
    observe:(id,fn)=>{f.exit=fn;},
    launch:async()=>{f.launches++;if(f.fail)throw Error('exe missing');},
    now:()=>f.t,log:m=>f.logs.push(m),report:v=>f.reports.push(v),
    diagnose:v=>f.diagnoses.push(v),...extra
  });
  return f;
}

test('兼容原接口：已有进程等待接口，不杀或重复拉起',async()=>{
  const f=fixture(); f.id=10;
  assert.equal((await f.poll({request:true})).status,'waiting');
  f.ok=true;
  assert.equal((await f.poll()).status,'ready');
  assert.equal(f.launches,0);
});

test('兼容原接口：初次启动和三次重试后熔断，明确启动可恢复',async()=>{
  for (const fail of [false,true]){
    const f=fixture(); f.fail=fail;
    for(let i=0;i<10;i++){await f.poll();f.t+=60000;}
    assert.equal(f.launches,4);
    assert.equal((await f.poll()).status,'failed');
    await f.poll({request:true});
    assert.equal(f.launches,5);
  }
});

test('兼容原接口：正常退出暂停，异常退出补拉，启动即退不视为手动退出',async()=>{
  for (const [ok,code,expected] of [[true,0,'paused'],[true,1,'starting'],[false,0,'starting']]){
    const f=fixture();f.id=10;f.ok=ok;await f.poll();f.exit(code);f.id=0;
    assert.equal((await f.poll()).status,expected);
    if(expected==='paused'){
      await f.poll();assert.equal(f.launches,0);
      await f.poll({request:true});assert.equal(f.launches,1);
    }
  }
});

test('兼容原接口：停止阶段和重叠轮询不会补拉两次',async()=>{
  const f=fixture();await f.poll({stopping:true});assert.equal(f.launches,0);
  await Promise.all([f.poll(),f.poll(),f.poll()]);await f.poll();
  assert.equal(f.launches,1);
});

test('状态字段齐全且时间为毫秒数值',async()=>{
  const f=fixture();f.t=123456;f.id=0;
  const item=await f.poll();
  for(const key of ['status','detail','at','pid','attempts','nextRetryAt','paused','recoveries','lastError','lastStartAt'])
    assert.ok(key in item,'缺少字段 '+key);
  assert.equal(item.at,123456);
  assert.equal(item.attempts,1);
  assert.equal(item.nextRetryAt,123456+15000);
  assert.equal(item.lastStartAt,123456);
  assert.equal(item.paused,false);
  assert.equal(item.lastError,null);
  const last=f.reports.at(-1);
  assert.deepEqual(last,item);
});

test('正常退出暂停持久化：恢复暂停状态后等待启动标记才拉起',async()=>{
  const f=fixture();f.id=10;f.ok=true;await f.poll();
  f.exit(0);f.id=0;
  const paused=await f.poll();
  assert.equal(paused.status,'paused');assert.equal(paused.paused,true);
  assert.equal(f.reports.at(-1).paused,true);
  // 守护重启：从持久化状态恢复 paused
  const g=fixture({paused:true});
  assert.equal((await g.poll()).status,'paused');
  assert.equal(g.launches,0);
  const started=await g.poll({request:true});
  assert.equal(started.status,'starting');assert.equal(started.paused,false);
  assert.equal(g.launches,1);
});

test('手动暂停不杀进程、不重复拉起，启动请求可恢复',async()=>{
  const f=fixture();f.id=10;f.ok=true;await f.poll();
  const item=await f.poll({pause:true});
  assert.equal(item.status,'paused');assert.equal(item.paused,true);
  assert.equal(item.pid,10);assert.equal(f.launches,0);
  await f.poll();assert.equal(f.launches,0);
  const resumed=await f.poll({request:true});
  assert.equal(resumed.status,'ready');assert.equal(resumed.paused,false);
  assert.equal(f.launches,0);
  f.id=0;f.ok=false;await f.poll({pause:true});await f.poll();
  assert.equal(f.launches,0);
});

test('残留辅助进程(-1)单列，不重复拉起',async()=>{
  const f=fixture();f.id=-1;
  const item=await f.poll();
  assert.equal(item.status,'orphan');assert.equal(item.pid,-1);
  assert.equal(item.attempts,0);assert.equal(f.launches,0);
  for(let i=0;i<3;i++){f.t+=60000;assert.equal((await f.poll()).status,'orphan');}
  assert.equal(f.launches,0);
});

test('进程在接口不通时30/60/120/180秒分级复探，不强杀',async()=>{
  const f=fixture();f.id=10;f.ok=false;
  assert.equal((await f.poll()).status,'waiting');
  assert.equal(f.diagnoses.length,0);
  f.t=29999;await f.poll();assert.equal(f.diagnoses.length,0);
  const points=[[30000,1,'30'],[60000,2,'60'],[120000,3,'120'],[180000,4,'180']];
  for(const [t,level,sec] of points){
    f.t=t;const item=await f.poll();
    assert.equal(item.status,'waiting');
    assert.match(item.detail,new RegExp(sec+' 秒（'+level+'/4 级复探诊断'));
    assert.equal(f.diagnoses.at(-1).level,level);
    assert.equal(f.diagnoses.at(-1).threshold,t);
  }
  f.t=200000;const later=await f.poll();
  assert.equal(later.status,'waiting');assert.equal(f.diagnoses.length,4);
  assert.match(later.detail,/180 秒（4\/4 级复探诊断/);
  assert.equal(f.launches,0);
});

test('异常退出退避重试耗尽后冷却再试',async()=>{
  const f=fixture();f.id=0;f.ok=false;
  const times=[[0,1,15000],[15000,2,45000],[45000,3,105000],[105000,4,705000]];
  for(const [t,att,next] of times){
    f.t=t;const item=await f.poll();
    assert.equal(item.status,'starting');
    assert.equal(item.attempts,att);
    assert.equal(item.nextRetryAt,next);
  }
  f.t=165000;let item=await f.poll();
  assert.equal(item.status,'failed');assert.equal(item.attempts,4);
  assert.equal(item.nextRetryAt,705000);assert.equal(f.launches,4);
  f.t=704999;item=await f.poll();
  assert.equal(item.status,'failed');assert.equal(f.launches,4);
  f.t=705000;item=await f.poll();
  assert.equal(item.status,'starting');assert.equal(item.attempts,1);
  assert.equal(f.launches,5);assert.equal(item.nextRetryAt,720000);
});

test('异常退出后恢复成功计入recoveries',async()=>{
  const f=fixture();f.id=10;f.ok=true;await f.poll();
  f.exit(1);f.id=0;
  assert.equal((await f.poll()).status,'starting');
  f.id=20;f.ok=true;
  const item=await f.poll();
  assert.equal(item.status,'ready');assert.equal(item.recoveries,1);
  assert.equal(f.launches,1);
});

test('requestPause/requestDesktop 写互斥标记并互相清理',()=>{
  const root=tempRoot('desktop-v2-markers-');
  try{
    requestDesktop(root);
    const start=path.join(root,'state','dsh-start.request');
    const pause=path.join(root,'state','dsh-pause.request');
    assert.ok(fs.existsSync(start));assert.ok(!fs.existsSync(pause));
    assert.ok(Date.now()-Number(fs.readFileSync(start,'utf8'))<5000);
    requestPause(root);
    assert.ok(fs.existsSync(pause));assert.ok(!fs.existsSync(start));
    assert.ok(Date.now()-Number(fs.readFileSync(pause,'utf8'))<5000);
    requestDesktop(root);
    assert.ok(fs.existsSync(start));assert.ok(!fs.existsSync(pause));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('状态文件原子写入且无临时残留',()=>{
  const root=tempRoot('desktop-v2-state-');
  try{
    const value={status:'ready',detail:'ok',at:1,pid:2,attempts:0,nextRetryAt:null,paused:false,recoveries:0,lastError:null,lastStartAt:1};
    writeSupervisorState(root,value);
    const dir=path.join(root,'state');
    const files=fs.readdirSync(dir);
    assert.deepEqual(files,['dsh-supervisor.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'dsh-supervisor.json'),'utf8')),value);
    writeSupervisorState(root,{...value,status:'paused',paused:true});
    assert.deepEqual(fs.readdirSync(dir),['dsh-supervisor.json']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'dsh-supervisor.json'),'utf8')).status,'paused');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('保留 Explorer 激活独立图标入口',()=>{
  const env=desktopActivation({SystemRoot:'C:\\Windows'});
  assert.equal(env.cmd,path.join('C:\\Windows','explorer.exe'));
  assert.deepEqual(env.args,['shell:AppsFolder\\com.deepseek.dsh']);
});

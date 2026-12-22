import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {operate,acknowledge,readState} from './ops-control.mjs';
import {desktopPid,bridgeReady,requestDesktop} from './dsh-supervisor.mjs';
import {requirePwsh7} from './pwsh-runtime.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const run=promisify(execFile);
const config=()=>JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8').replace(/^\uFEFF/,''));
const desktop=()=>readState(root,'dsh-supervisor.json');
const flag=name=>process.argv.includes('--'+name);
export async function taskCount(port,cfg){
  if(!Number.isInteger(port)||port<1||port>65535)return null;
  try{
    const {NodeApiClient,unwrap}=await import('../src/dsh-client.js');
    const d=cfg.dsh||{};
    const api=new NodeApiClient('http://127.0.0.1:'+port,3500,{token:d.authToken,tokenExplicit:d.authTokenExplicit===true,header:d.authHeader,prefix:d.authPrefix});
    const {items}=unwrap(await api.sessions.list({}),'session.list');
    if(!Array.isArray(items)||items.some(i=>typeof i.running!=='boolean'))return null;
    return items.filter(i=>i.running).length;
  }catch{return null}
}
async function waitFor(check,ms){
  const end=Date.now()+ms;
  do{if(await check())return true;await delay(1000)}while(Date.now()<end);
  return false;
}
async function stopServices(ctx,onlyDesktop=false){
  const args=['-NoProfile','-NonInteractive','-File',path.join(root,'scripts','stop-all.ps1'),'-Managed'];
  if(onlyDesktop)args.push('-DshOnly','-WithDsh');
  else if(flag('with-dsh'))args.push('-WithDsh');
  ctx.update('stopping',onlyDesktop?'正在关闭当前桌面的 DSH':'正在停止守护、桥接与配套服务');
  try{
    const exe=requirePwsh7();
    const {stdout}=await run(exe,args,{cwd:root,timeout:90000,windowsHide:true});
    if(!onlyDesktop)console.log(stdout.trim().slice(-1100));
  }catch(e){throw Error('关闭未通过验收，请查看 state/ops-stop.log（'+(e?.code?e.code+'：':'')+(e?.message||'执行异常')+'）')}
}
async function desktopAction(action,ctx){
  const {requestPause}=await import('./dsh-supervisor.mjs');
  const cfg=config(),port=Number(cfg.consolePort)||3100;
  const before=desktop();
  if(!before||Date.now()-before.at>45000||cfg.dsh?.autoStart===false)throw Error('守护未运行或已禁用，请先启动全部并检查配置');
  const old=await desktopPid();
  if(action==='dshPause'||action==='dshRestart'){
    if(action==='dshRestart'&&old>0){
      const token=cfg.consoleToken||fs.readFileSync(path.join(root,'state/console-token'),'utf8').trim();
      const res=await fetch('http://127.0.0.1:'+port+'/api/status',{headers:{'x-console-token':token},redirect:'error',signal:AbortSignal.timeout(4000)});
      const busy=await taskCount((await res.json()).boot?.dshPort,cfg);
      if(busy!==0)throw Error(busy?'仍有 DSH 任务执行，请等待结束':'任务占用未知，未中断桌面进程');
    }
    ctx.update('pausing','等待守护确认暂停自动拉起');
    const since=Date.now();
    requestPause(root);
    const confirmed=await waitFor(()=>{const d=desktop();return d?.at>=since&&d.paused},35000);
    if(!confirmed){if(action==='dshRestart'&&!before.paused)requestDesktop(root);throw Error('暂停未确认，请检查守护状态')}
    if(action==='dshPause')return {result:'ok',detail:'自动拉起已暂停，当前进程保留'};
    try{
      if(old>0&&await desktopPid()!==old)throw Error('桌面进程已变化，请重新检查');
      if(old!==0)await stopServices(ctx,true);
    }finally{requestDesktop(root)}
  }else requestDesktop(root);
  ctx.update('verifying','等待 DSH 桌面进程与桥接接口就绪');
  let n=0;
  const ok=await waitFor(async()=>{
    const d=desktop();
    if(!d?.paused&&d?.status==='ready'&&d.at>before.at&&d.pid>0&&(action!=='dshRestart'||d.pid!==old)&&await desktopPid()===d.pid&&await bridgeReady(root,port))n++;
    else n=0;
    return n>=2;
  },180000);
  return {result:ok?'ok':'degraded',detail:ok?'DSH 已就绪，自动守护已恢复':'DSH 就绪超时，请检查桌面和守护日志'};
}
if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  const action=process.argv[2];
  process.exitCode=await operate(root,action,process.argv.find(a=>a.startsWith('--attempt='))?.slice(10),async ctx=>{
    if(action==='stop'){
      await stopServices(ctx);
      return {result:'ok',detail:flag('with-dsh')?'已关闭服务及 DSH':'已关闭服务，保留 QQ 与 DSH'};
    }
    if(action.startsWith('dsh'))return desktopAction(action,ctx);
    throw Error('不支持的动作');
  },acknowledge);
}

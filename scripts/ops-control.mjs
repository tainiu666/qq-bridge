import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

export const actions=['start','stop','restart','restartFull','dshStart','dshRestart','dshPause','dshResume'];
const state=(root,file)=>path.join(root,'state',file);
export function readState(root,file){
  try{return JSON.parse(fs.readFileSync(state(root,file),'utf8').replace(/^\uFEFF/,''))}catch{return null}
}
export function atomic(root,file,value){
  const target=state(root,file), temp=target+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,target)}
  finally{fs.rmSync(temp,{force:true})}
}
function alive(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true}catch(e){return e.code==='EPERM'}
}
export function currentOperation(root){
  const op=readState(root,'ops-current.json');
  if(op?.running&&!alive(op.pid))return {...op,running:false,result:'failed',phase:'done',detail:'执行进程已退出，未收到完成报告'};
  return op;
}
// OS 管理互斥，进程退出自动释放。管道不接受任何指令。
async function exclusive(root){
  const key=createHash('sha256').update(fs.realpathSync.native(root).toLowerCase()).digest('hex').slice(0,24);
  const name=process.platform==='win32'?'\\\\.\\pipe\\qqb-ops-'+key:path.join(os.tmpdir(),'qqb-ops-'+key+'.sock');
  const server=net.createServer(s=>s.destroy());
  return new Promise((resolve,reject)=>{
    server.once('error',e=>e.code==='EADDRINUSE'?resolve(null):reject(e));
    server.listen(name,()=>resolve(()=>new Promise(done=>server.close(done))));
  });
}
const OP='ops-current.json',CANCEL='ops-cancel.json';
export const cancelRequested=(root,id)=>readState(root,CANCEL)?.target===id;
export async function operate(root,action,attempt,work,ack=()=>{},{cancelWaitMs=120000}={}){
  if(!actions.includes(action))throw Error('未知动作');
  fs.mkdirSync(state(root,''),{recursive:true});
  attempt ||= randomUUID();
  let release=await exclusive(root);
  const previous=currentOperation(root);
  const busy=()=>{ack({ok:false,busy:true,error:'已有运维操作执行中，请等待完成'});return 3};
  let accepted=false;
  if(!release&&action==='stop'&&previous?.running&&previous.action==='start'){
    const cancelLock=await exclusiveCancel(root);
    if(!cancelLock)return busy();
    try{
      if(currentOperation(root)?.attempt!==previous.attempt)return busy();
      const startedAt=Date.now();
      atomic(root,CANCEL,{target:previous.attempt,attempt,pid:process.pid});
      ack({ok:true,attempt});accepted=true;
      const deadline=startedAt+cancelWaitMs;
      while(!release && Date.now()<deadline){
        await delay(Math.min(200,deadline-Date.now()));
        release=await exclusive(root);
      }
      if(!release){
        const marker=readState(root,CANCEL);
        if(marker?.attempt===attempt && marker.target===previous.attempt)fs.rmSync(state(root,CANCEL),{force:true});
        // 启动进程仍持锁，不能用停止失败覆盖它的当前状态。
        const failed={action,attempt,pid:process.pid,startedAt,finishedAt:Date.now(),
          phase:'done',running:false,result:'failed',detail:'取消启动超时，检查启动进程'};
        fs.appendFileSync(state(root,'ops-history.jsonl'),JSON.stringify(failed)+'\n');
        return 1;
      }
    }finally{await cancelLock()}
  }
  if(!release)return busy();
  try{
    const takeover=readState(root,CANCEL);
    if(takeover&&takeover.attempt!==attempt&&alive(takeover.pid))return busy();
    if(takeover)fs.rmSync(state(root,CANCEL),{force:true});
    const op={action,attempt,pid:process.pid,running:true,startedAt:Date.now(),phase:'init',detail:'已受理'};
    const update=(phase,detail)=>{Object.assign(op,{phase,detail});atomic(root,OP,op)};
    update('init','已受理');
    if(!accepted)ack({ok:true,attempt});
    let result='failed',detail='执行失败';
    try{
      const out=await work({update,attempt,cancelled:()=>cancelRequested(root,attempt)});
      result=out.result;detail=out.detail;
    }catch(e){detail=e.message;console.error(detail)}
    Object.assign(op,{phase:'done',running:false,finishedAt:Date.now(),result,detail});
    atomic(root,OP,op);
    fs.appendFileSync(state(root,'ops-history.jsonl'),JSON.stringify(op)+'\n');
    return result==='ok'?0:result==='degraded'?2:result==='busy'?3:1;
  }finally{await release()}
}
function exclusiveCancel(root){
  const dir=state(root,'ops-cancel');fs.mkdirSync(dir,{recursive:true});return exclusive(dir);
}
export function acknowledge(message){
  if(process.connected)process.send(message,()=>process.disconnect());
}
export function launchAction(root,action,attempt,launch=spawn){
  if(!actions.includes(action))return Promise.resolve({ok:false,error:'未知动作'});
  const restart=action==='restart'||action==='restartFull';
  const file=restart?'restart-all.mjs':action==='start'?'start-all.mjs':'ops-worker.mjs';
  const args=restart?['--trigger=console',...(action==='restartFull'?['--with-dsh']:[])]:[action];
  return new Promise(resolve=>{
    const child=launch(process.execPath,[path.join(root,'scripts',file),...args,'--attempt='+attempt],
      {cwd:root,windowsHide:true,detached:true,stdio:['ignore','ignore','ignore','ipc']});
    let done=false;
    const finish=reply=>{if(done)return;done=true;clearTimeout(timer);child.unref();resolve(reply)};
    const timer=setTimeout(()=>finish({ok:false,error:'受理回执超时，请核对操作记录'}),15000);
    child.once('message',finish);
    child.once('error',e=>finish({ok:false,error:e.message}));
    child.once('exit',()=>finish({ok:false,error:'未收到操作回执，请核对操作记录'}));
  });
}

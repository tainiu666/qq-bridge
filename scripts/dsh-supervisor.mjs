import fs from 'node:fs';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const procQuery="$p=@(Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" -ErrorAction Stop | Where-Object SessionId -eq ([Diagnostics.Process]::GetCurrentProcess().SessionId));$ids=@($p.ProcessId);$m=$p|Where-Object {$_.ParentProcessId -notin $ids -and $_.CommandLine -and $_.CommandLine -notmatch '--type='}|Select-Object -First 1; if($m){$m.ProcessId}elseif($p.Count){-1}else{0}";
// 退避序列：初次启动 + 三次重试；耗尽后进入冷却，冷却结束再开新一轮。
const RETRY_DELAYS=[15000,30000,60000];
const COOLDOWN=600000;
// 进程在运行但接口不通时的分级复探时点（毫秒），只诊断不杀进程。
const PROBE_STEPS=[30000,60000,120000,180000];
export async function desktopPid() {
  // -1 表示只有辅助进程或看不清归属，不冒险杀进程。
  const {stdout}=await run('pwsh',['-NoProfile','-NonInteractive','-Command',procQuery],{timeout:8000,windowsHide:true});
  if(!/^-?\d+$/.test(stdout.trim())) throw Error('无法确认 DSH 进程');
  return Number(stdout.trim());
}

export async function bridgeReady(root,port) {
  try {
    const cfg=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8').replace(/^\uFEFF/,''));
    const token=cfg.consoleToken || fs.readFileSync(path.join(root,'state','console-token'),'utf8').trim();
    const response=await fetch('http://127.0.0.1:'+port+'/api/status',{
      headers:{'x-console-token':token},redirect:'error',signal:AbortSignal.timeout(3000)
    });
    return response.ok && (await response.json()).dshReady===true;
  } catch {return false;}
}

// 原子写守护状态：先写同目录临时文件再 rename，避免读到半截 JSON。
export function writeSupervisorState(root,value) {
  const dir=path.join(root,'state');
  fs.mkdirSync(dir,{recursive:true});
  const target=path.join(dir,'dsh-supervisor.json');
  const tmp=path.join(dir,'dsh-supervisor.json.'+process.pid+'.tmp');
  fs.writeFileSync(tmp,JSON.stringify(value));
  fs.renameSync(tmp,target);
}

export function createSupervisor({pid,ready,launch,observe,log,now=Date.now,report=()=>{},diagnose=()=>{},paused:initialPaused=false}) {
  let readySince=null;
  let watched=0,exitCode,stable=false,attempts=0,next=0,paused=initialPaused===true,previous='',running=false;
  let recoveries=0,lastError=null,lastStartAt=null,recovering=false;
  let waitSince=null,probeLevel=0;
  function state(status,detail,pidOverride) {
    const item={status,detail,at:now(),pid:pidOverride===undefined?watched:pidOverride,attempts,
      nextRetryAt:!paused&&!watched&&next?next:null,paused,recoveries,lastError,lastStartAt};
    const key=[status,attempts,item.pid,paused?1:0,recoveries,detail].join('/');
    if(key!==previous){log('[DSH] '+detail);previous=key;}
    report(item);
    return item;
  }
  return async function poll({request=false,stopping=false,pause=false}={}) {
    if(running || stopping) return;
    running=true;
    try {
      if(request){
        // 启动标记：解除暂停并重置退避额度。
        paused=false;attempts=0;next=0;lastError=null;waitSince=null;probeLevel=0;
      } else if(pause){
        // 手动暂停：只落状态，不杀任何进程。
        paused=true;
      }
      const current=await pid();
      if(paused){
        if(current>0){
          if(watched!==current){
            watched=current;exitCode=undefined;stable=false;readySince=null;waitSince=null;probeLevel=0;
            observe(current,code=>{if(watched===current)exitCode=code;});
          }
          const ok=await ready();
          stable=ok;
          return state('paused',ok?'手动暂停中，保留现有进程，接口仍就绪':'手动暂停中，保留现有进程，接口未通（不重启、不强杀）');
        }
        if(current===-1) return state('orphan','检测到残留辅助进程(-1)，无法归属主进程，不重复拉起',-1);
        if(watched){watched=0;stable=false;readySince=null;waitSince=null;probeLevel=0;}
        return state('paused','手动暂停中，不自动拉起；点击启动全部可恢复');
      }
      if(current===-1){
        // 残留辅助进程单列为 orphan，不视为主进程、不重复拉起。
        if(watched){watched=0;stable=false;readySince=null;waitSince=null;probeLevel=0;}
        return state('orphan','检测到残留辅助进程(-1)，无法归属主进程，不重复拉起',-1);
      }
      if(current>0){
        if(watched!==current){
          watched=current;exitCode=undefined;stable=false;readySince=null;waitSince=null;probeLevel=0;
          observe(current,code=>{if(watched===current)exitCode=code;});
        }
        if(await ready()){
          stable=true;readySince??=now();waitSince=null;probeLevel=0;
          // 短暂连通后反复崩溃不能无限刷新重试额度。
          if(now()-readySince>=60000){attempts=0;next=0;}
          if(recovering){recoveries++;recovering=false;}
          return state('ready','桌面进程与桥接接口均就绪');
        }
        readySince=null;
        waitSince??=now();
        const waited=now()-waitSince;
        const before=probeLevel;
        while(probeLevel<PROBE_STEPS.length && waited>=PROBE_STEPS[probeLevel]) probeLevel++;
        if(probeLevel>before){
          const level=Math.min(probeLevel,PROBE_STEPS.length);
          diagnose({pid:watched,level,waited,threshold:PROBE_STEPS[probeLevel-1]});
        }
        if(probeLevel>0){
          const stage=Math.min(probeLevel,PROBE_STEPS.length);
          return state('waiting','进程在运行，接口未通已达 '+PROBE_STEPS[stage-1]/1000+' 秒（'+stage+'/'+PROBE_STEPS.length+' 级复探诊断），继续等待，不强制结束进程');
        }
        return state('waiting','进程在运行，等待桥接确认；保留现有会话');
      }
      if(watched){
        const normalExit=!request && stable && exitCode===0;
        if(normalExit) paused=true;
        else if(!request){recovering=true;lastError='进程退出，退出码 '+(exitCode??'未知');}
        watched=0;stable=false;readySince=null;waitSince=null;probeLevel=0;
      }
      if(paused) return state('paused','检测到正常退出，暂停补拉；点击启动全部可恢复');
      if(attempts>=4){
        if(now()>=next) attempts=0;
        else return state('failed','初次启动和三次重试均失败，冷却中，'+Math.ceil((next-now())/1000)+' 秒后自动再试');
      }
      if(now()<next) return state('backoff','等待再次检查，已尝试 '+attempts+' 次');
      attempts++;
      lastStartAt=now();
      next=now()+(attempts>=4?COOLDOWN:RETRY_DELAYS[attempts-1]);
      try {
        await launch();
        return state('starting','已发起第 '+attempts+' 次启动，等待进程和接口确认');
      } catch(err) {
        lastError=err.code||err.message||String(err);
        return state('error','启动失败 '+lastError+'，第 '+attempts+' 次');
      }
    } finally {running=false;}
  };
}

function stateDir(root){
  const dir=path.join(root,'state');
  fs.mkdirSync(dir,{recursive:true});
  return dir;
}

// 手动暂停：写暂停请求，清理互斥的启动标记。
export function requestPause(root) {
  const dir=stateDir(root);
  try{fs.unlinkSync(path.join(dir,'dsh-start.request'));}catch{}
  fs.writeFileSync(path.join(dir,'dsh-pause.request'),String(Date.now()));
}
// 恢复启动：写启动请求，清理互斥的暂停标记。
export function requestDesktop(root) {
  const dir=stateDir(root);
  try{fs.unlinkSync(path.join(dir,'dsh-pause.request'));}catch{}
  fs.writeFileSync(path.join(dir,'dsh-start.request'),String(Date.now()));
}
// 由当前桌面的 Explorer 激活注册应用，避免直接创建的子进程继承 ChatGPT 包身份。
// Explorer 只负责转交启动请求，退出码不能用来判断 DSH 是否被手动关闭。
export function desktopActivation(env=process.env) {
  return {cmd:path.join(env.SystemRoot || 'C:\\Windows','explorer.exe'),
    args:['shell:AppsFolder\\com.deepseek.dsh']};
}
export function desktopGuard(root,readConfig,log) {
  const stateDirPath=path.join(root,'state');
  const file=name=>path.join(stateDirPath,name);
  const exe=path.join(process.env.LOCALAPPDATA||'', 'Programs','DeepSeek Harness','DeepSeek Harness.exe');
  let observer;
  // 暂停状态持久化：重启守护后从状态文件恢复，直到收到启动标记。
  let restoredPaused=false;
  try{restoredPaused=JSON.parse(fs.readFileSync(file('dsh-supervisor.json'),'utf8')).paused===true;}catch{}
  const poll=createSupervisor({
    pid:desktopPid,log,paused:restoredPaused,
    ready:()=>bridgeReady(root,Number(readConfig().consolePort)||3100),
    report:value=>writeSupervisorState(root,value),
    diagnose:info=>log('[DSH] 接口分级复探 '+info.level+'/'+PROBE_STEPS.length+'：'+info.waited+'ms 未通，pid='+info.pid+'（不强杀）'),
    launch:()=>new Promise((resolve,reject)=>{
      if(!path.isAbsolute(exe)||!fs.existsSync(exe)) return reject(Error('找不到 DeepSeek Harness.exe'));
      const env={...process.env};
      delete env.ELECTRON_RUN_AS_NODE;
      const {cmd,args}=desktopActivation();
      const child=spawn(cmd,args,{cwd:path.dirname(cmd),stdio:'ignore',windowsHide:true,env});
      child.once('error',reject);
      child.once('spawn',()=>{child.unref();resolve();});
    }),
    observe:(id,done)=>{
      // 先持有进程句柄，退出后才可读取退出码。守护退出时观察器自行结束。
      observer?.kill();
      const script='$p=[Diagnostics.Process]::GetProcessById('+id+');$null=$p.Handle;while(!$p.WaitForExit(3000)){if(!(Get-Process -Id '+process.pid+' -ErrorAction SilentlyContinue)){exit}};$p.ExitCode';
      observer=execFile('pwsh',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true},(err,out)=>{
        if(!err && /^-?\d+$/.test(out.trim())) done(Number(out.trim()));
      });
      observer.unref();
    }
  });
  return async ()=>{
    const cfg=readConfig();
    if(cfg.dsh?.autoDiscoverPort===false && cfg.dsh?.autoStart!==true) return;
    if(cfg.dsh?.baseUrl && cfg.dsh?.autoStart!==true) {
      const host=new URL(cfg.dsh.baseUrl).hostname;
      if(!['localhost','127.0.0.1','[::1]'].includes(host)) return;
    }
    if(cfg.dsh?.autoStart===false) return;
    const marker=file('dsh-start.request');
    try{
      const op=JSON.parse(fs.readFileSync(file('ops-current.json'),'utf8'));
      if(op.running&&['stop','restart','restartFull'].includes(op.action)&&['init','baseline','stopping','releasing'].includes(op.phase)){
        process.kill(op.pid,0);
        return;
      }
    }catch{}
    const pauseMarker=file('dsh-pause.request');
    let request=false,pause=false;
    if(fs.existsSync(pauseMarker)){
      // 暂停请求优先，并清理互斥的启动标记。
      pause=true;
      try{fs.unlinkSync(pauseMarker);}catch{}
      try{fs.unlinkSync(marker);}catch{}
    } else if(fs.existsSync(marker)){
      const age=Date.now()-Number(fs.readFileSync(marker,'utf8'));
      request=age>=0 && age<180000;
      try{fs.unlinkSync(marker);}catch{}
      if(request){try{fs.unlinkSync(pauseMarker);}catch{}}
    }
    let stopping=false;
    try {
      const r=JSON.parse(fs.readFileSync(file('restart-all.json'),'utf8'));
      stopping=fs.existsSync(file('restart-all.lock')) && ['baseline','stopping','releasing'].includes(r.phase);
    }catch{}
    await poll({request,pause,stopping});
  };
}

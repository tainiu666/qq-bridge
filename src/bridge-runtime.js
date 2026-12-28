// 桥接单实例锁与计划任务重启控制。
// 由 bridge.js 注入 fs/path/process/execFile/execFileSync/logger，保持测试夹具可替换。
export function createBridgeRuntime({
  root,
  stateDir,
  fs,
  path,
  processRef = process,
  execFile,
  execFileSync,
  readJsonSafe,
  atomicWriteJson,
  log = () => {},
  setTimeoutFn = setTimeout,
} = {}) {
  const LOCK_FILE = path.join(stateDir, 'bridge.lock');
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(root, 'config.json'), {});
    const port = Number(cfg?.consolePort);
    // consolePort: 0 是测试夹具的合法写法（让系统分配端口），此时配置值不能用来探测；
    // 返回 null（未知），调用方不得把「未知」当成「没人跑」的证据。
    if (!Number.isInteger(port) || port <= 0) return null;
    if (processRef.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来返回 null（未知）：绝不能当成「端口空闲 ⇒ 没有实例」，那正是双实例的来源。
    return null;
  }
}

const LOCK_STARTUP_GRACE_MS = 120 * 1000;
const LOCK_STARTUP_RETRIES = 3;
const LOCK_STARTUP_RETRY_DELAY_MS = 2000;

/** 同步小睡：acquireLock 是同步函数，启动阶段没有可 await 的上下文。 */
function sleepSyncBlocking(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

/** 某个 PID 现在的可执行映像名（小写）；取不到返回空串。 */
function processImageNameOf(pid) {
  try {
    if (processRef.platform === 'win32') {
      const out = execFileSync('tasklist.exe', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /^"([^"]+)"/.exec(out.trim());
      return m ? String(m[1]).toLowerCase() : '';
    }
    return fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim().toLowerCase();
  } catch {
    return '';
  }
}

/** 读锁文件：支持新 JSON 与旧纯 PID 文本；读不到或写坏返回 null（按过期处理）。 */
function readLockRecord() {
  let raw = '';
  try {
    raw = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const rec = JSON.parse(raw);
      const pid = Number(rec?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { pid, startedAt: Number(rec?.startedAt) || 0, exe: String(rec?.exe ?? '').toLowerCase(), legacy: false };
    } catch {
      return null;
    }
  }
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, startedAt: 0, exe: '', legacy: true };
}

/** 锁文件年龄（毫秒）；stat 不到时按「很旧」处理。 */
function lockAgeMs() {
  try { return Date.now() - fs.statSync(LOCK_FILE).mtimeMs; } catch { return Number.POSITIVE_INFINITY; }
}

function acquireLock() {
  fs.mkdirSync(stateDir, { recursive: true });
  // 原子创建：flag 'wx' 一次性写入完整 JSON，避免「先建空文件再写」的窗口被别的进程当成过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, JSON.stringify({
        pid: processRef.pid,
        startedAt: Date.now(),
        exe: path.basename(processRef.execPath || '')
      }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;

  // ── 已有锁文件：判定它是活的还是过期。
  //
  // 2026-11-14 修：acquireLock 在启动最早期执行（main 开头），而控制台 server.listen()
  // 在上万行之后。中间这段「PID 存活 + 端口还没占」是**正常启动中状态**，旧逻辑却判它过期
  // 并删锁 —— 第二个实例就能把活实例的锁抢走：双实例抢同一条 OneBot 事件流、重复回群、
  // 互相覆盖 sessions.json。现在四道判据：
  //   ① 端口已监听         ⇒ 一定活着（最强证据，直接退出）
  //   ② PID 不存在         ⇒ 过期
  //   ③ PID 存活但映像不符 ⇒ PID 被回收给了别的程序，过期
  //   ④ 存活、端口未监听   ⇒ 可能正在启动：宽限期内退避等待，超时才判过期
  // 端口探测不出来（null）时保守退出：宁可让人手删锁，也不冒双实例的风险。
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 8) {
      console.error('[bridge] 锁判定反复失败，为避免双实例直接退出。若确认没有实例在跑，删除 ' + LOCK_FILE + ' 后重试。');
      processRef.exit(2);
    }
    const rec = readLockRecord();
    if (!rec) {
      // 空文件 / 坏 JSON / 非法旧格式：按过期锁处理。
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    const portInUse = consolePortInUse();
    if (portInUse === true) {
      console.error('[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ' + rec.pid + '）。若确认没有，请先停掉它或改 config.json 的 consolePort。');
      processRef.exit(2);
    }
    let alive = false;
    try {
      processRef.kill(rec.pid, 0);
      alive = true;
    } catch (error) {
      // ESRCH = 进程不存在（过期）；EPERM/未知 = 存在但碰不到，保守当存活。
      alive = error?.code !== 'ESRCH';
    }
    if (!alive) {
      console.error('[bridge] 锁文件 PID ' + rec.pid + ' 已不存在，按过期锁处理。');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    if (portInUse === null) {
      console.error('[bridge] 无法探测控制台端口占用（consolePort 未配置或探测命令不可用），而锁文件 PID ' + rec.pid + ' 仍存活。为避免双实例，本次退出。若确认其已死：删除 ' + LOCK_FILE + ' 后重试。');
      processRef.exit(2);
    }
    // ③ PID 回收检测：只有新格式锁才有 exe 字段，旧锁跳过（靠 ④ 的年龄兜底）。
    if (rec.exe) {
      const img = processImageNameOf(rec.pid);
      if (img && img !== rec.exe) {
        console.error('[bridge] 锁文件 PID ' + rec.pid + ' 现在属于 ' + img + '（记录为 ' + rec.exe + '），判定为 PID 回收后的过期锁。');
        try { fs.unlinkSync(LOCK_FILE); } catch {}
        if (tryCreate()) return;
        continue;
      }
    }
    // ④ 存活但端口未监听：宽限期内视为「另一个实例正在启动」。
    const age = lockAgeMs();
    if (age > LOCK_STARTUP_GRACE_MS) {
      console.error('[bridge] 锁文件 PID ' + rec.pid + ' 存活但控制台端口空闲、且锁已 ' + Math.round(age / 1000) + ' 秒未更新，按过期锁处理。');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    if (attempt >= LOCK_STARTUP_RETRIES) {
      console.error('[bridge] 已有实例在运行（PID ' + rec.pid + '；锁在 ' + Math.round(age / 1000) + ' 秒前写入、端口尚未监听 ⇒ 它可能正在启动）。本次退出，避免双实例抢消息。若确认其已死：删除 ' + LOCK_FILE + ' 后重试。');
      processRef.exit(2);
    }
    console.error('[bridge] 锁文件 PID ' + rec.pid + ' 存活但控制台端口未监听（锁 ' + Math.round(age / 1000) + ' 秒前写入），等 ' + (LOCK_STARTUP_RETRY_DELAY_MS / 1000) + ' 秒后重试 ' + (attempt + 1) + '/' + LOCK_STARTUP_RETRIES + '…');
    sleepSyncBlocking(LOCK_STARTUP_RETRY_DELAY_MS);
    if (tryCreate()) return;
  }
}
function releaseLock() {
  try {
    const rec = readLockRecord();
    if (rec && rec.pid === processRef.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* 锁文件不存在或不可读：无需释放 */ }
}

// ── 重启链路的小工具（控制台用）──────────────────────────────────────────────
const RESTART_TASK = 'QQBridge-Restart';
let restartSubmissionPending = false;
// 计划任务下发结果：schtasks 真失败时页面要能看见（桥接没被杀，所以还读得到）
const RESTART_LAUNCH_FILE = path.join(stateDir, 'restart-all-launch.json');
function writeRestartLaunch(record) {
  try {
    const tmp = RESTART_LAUNCH_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(record), 'utf8');
    fs.renameSync(tmp, RESTART_LAUNCH_FILE);
  } catch {}
}
const RESTART_TRIGGER_HINT = path.join(stateDir, 'restart-trigger.json');

/** 计划任务有没有注册（没注册时 /run 只会失败，提前说清楚）。 */
function restartTaskRegistered() {
  try {
    execFileSync('schtasks.exe', ['/query', '/tn', RESTART_TASK], {
      timeout: 8000, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore']
    });
    return true;
  } catch { return false; }
}

/**
 * 把一次完整重启交给计划任务。
 * trigger 会写进 state/restart-trigger.json，由 restart-all.mjs 认领，
 * 报告里就能看出这次到底是 7799 控制台还是 3100 页面点的。
 */
function armRestartTask(trigger, attempt) {
  if (restartSubmissionPending) {
    throw Object.assign(new Error('已有重启指令正在下发'), { statusCode: 409 });
  }
  atomicWriteJson(RESTART_TRIGGER_HINT, { trigger, attempt, at: Date.now() });
  restartSubmissionPending = true;
  const onResult = (error, _stdout, stderr) => {
    restartSubmissionPending = false;
    if (error) {
      const detail = String(stderr || error.message || 'schtasks 下发失败').trim().slice(0, 300);
      writeRestartLaunch({ attempt, ok: false, error: detail, at: Date.now() });
      log('控制台：安全重启指令下发失败：' + detail);
    } else {
      log('控制台：已下发安全重启全部服务（' + trigger + '）');
    }
  };
  setTimeoutFn(() => {
    try { execFile('schtasks.exe', ['/run', '/tn', RESTART_TASK], { timeout: 15000, windowsHide: true }, onResult); }
    catch (error) { onResult(error); }
  }, 400);
}

  return {
    LOCK_FILE, RESTART_LAUNCH_FILE, consolePortInUse, readLockRecord, lockAgeMs,
    acquireLock, releaseLock, writeRestartLaunch, restartTaskRegistered, armRestartTask,
  };
}

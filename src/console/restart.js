import { makeRestartAttempt, restartLaunchView } from '../restart-state.js';

export function registerRestartRoutes(on, deps) {
  const {
    bootSnapshot, guardAlreadyRunning, restartTaskRegistered, armRestartTask, setTimeout, log,
    restartBridge, path, ROOT, fs, readJsonBoundedFile, RESTART_LAUNCH_FILE, process,
  } = deps;

  on('POST', '/api/restart', ({ sendJson }) => {
    // 没有守护窗口时自行退出 = 一睡不醒（页面上表现为"点了就再也不回来"）。
    // 先确认 guard.lock 的 PID 还活着：活着才走"退出 → 5 秒后被拉起"；
    // 没人看门就把这次点击升级成一次完整的「安全重启全部服务」，不留死页面。
    // old 是「这次点之前那个进程」的自证：前端只有看到 pid/startedAt 变了才算真的重启完。
    const previousBoot = bootSnapshot();
    const oldProcess = { pid: previousBoot.pid, startedAt: previousBoot.startedAt };
    if (!guardAlreadyRunning()) {
      if (!restartTaskRegistered()) {
        sendJson({ ok: false, error: '当前没有守护进程在管桥接，计划任务 QQBridge-Restart 也未注册：先运行 pwsh -File scripts/register-manual-tasks.ps1' }, 500);
        return;
      }
      const upgradedAttempt = makeRestartAttempt();
      armRestartTask('bridge', upgradedAttempt);
      sendJson({ ok: true, upgraded: true, old: oldProcess, attempt: upgradedAttempt, message: '当前没有守护窗口在管桥接，单独重启会回不来；已改为「安全重启全部服务」。' });
      return;
    }
    // 文案要对得上实测：guard 5 秒内就拉起，但桥接自己连 SnowLuma/DSH 还要 30~60 秒。
    sendJson({ ok: true, old: oldProcess, message: '正在重启桥接（守护窗口 5 秒内拉起，桥接就绪约 30~60 秒）…' });
    setTimeout(() => {
      log('控制台：重启桥接');
      restartBridge();
    }, 500);
    return;
  });

  on('POST', '/api/services/restart-all', ({ sendJson }) => {
    const restarter = path.join(ROOT, 'scripts', 'restart-all.mjs');
    if (!fs.existsSync(restarter)) {
      sendJson({ ok: false, error: '缺少 scripts/restart-all.mjs，先把脚本同步到本机' }, 500);
      return;
    }
    if (!restartTaskRegistered()) {
      sendJson({ ok: false, error: '计划任务 QQBridge-Restart 未注册：先运行 pwsh -File scripts/register-manual-tasks.ps1' }, 500);
      return;
    }
    // attempt = 本次尝试的关联 id：报告带它，页面只认它（旧报告不能提前结束轮询）。
    const attempt = makeRestartAttempt();
    armRestartTask('bridge', attempt);
    sendJson({ ok: true, attempt, message: '正在下发安全重启指令，等待本次重启报告。' });
    return;
  });

  on('GET', '/api/services/restart-all/status', ({ sendJson }) => {
    // 有界读：报告/锁只是状态快照，坏文件或异常大文件一律当「没有」，不拖住轮询。
    const report = readJsonBoundedFile(path.join(ROOT, 'state', 'restart-all.json'), fs, 512 * 1024);
    const lock = readJsonBoundedFile(path.join(ROOT, 'state', 'restart-all.lock'), fs, 16 * 1024);
    const launch = restartLaunchView(readJsonBoundedFile(RESTART_LAUNCH_FILE, fs, 16 * 1024));
    let running = false;
    if (lock && Number.isFinite(Number(lock.pid))) {
      const age = Date.now() - Number(lock.startedAt || 0);
      if (age >= 0 && age <= 15 * 60 * 1000) {
        try { process.kill(Number(lock.pid), 0); running = true; }
        catch (error) { running = error?.code === 'EPERM'; }
      }
    }
    // attempt 让前端只认本次报告；launch 让 schtasks 下发失败能被看见（旧字段一个不动）
    sendJson({ ok: true, running, report, attempt: (report && typeof report.attempt === 'string') ? report.attempt : null, launch });
    return;
  });
}

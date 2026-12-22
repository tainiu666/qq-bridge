// ffmpeg / 通用外部命令的共享底层执行器。
//
// 四个媒体模块原本各自用 spawn/execFile 包了一层，超时文案、stderr 上限、
// error/close 处理略有差异。这里只统一「进程启动 + 超时 kill + stdout/stderr
// 收集与上限 + error/close 事件处置」，返回统一结构；各模块保留自己的对外
// 返回形状与错误文案（适配层在各模块内，调用点和测试断言零变化）。
//
// 统一返回结构：
//   { ok, status, signal, stdout, stderr, error, code, timedOut, spawnFailed, spawnThrew }
//   · ok         正常关闭且退出码为 0
//   · status     关闭时的退出码（未关闭/启动失败/超时为 null）
//   · signal     关闭时的终止信号（非信号关闭为 null）
//   · stdout     已收集的 stdout 尾部（超过 stdoutLimit 丢头部，0 表示不收集）
//   · stderr     已收集的 stderr 尾部（超过 stderrLimit 丢头部）
//   · error      启动/子进程 error 的原 Error（超时/正常退出/非零退出为 null）
//   · code       error.code（如 ENOENT / ERR_INVALID_ARG_VALUE）
//   · timedOut   超时已经触发并已尝试 kill，Promise 立刻结算（不等 close）
//   · spawnFailed 启动失败：spawn 同步抛出或子进程 error 事件
//   · spawnThrew spawn() 同步抛出（参数非法等），与异步 error 事件可区分
//
// stderrFile：把 stderr 重定向到文件（沙箱里 pipe 可能 EPERM 的调用方用）；
// 文件打不开时退回 ignore，与旧实现一致。
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const DEFAULT_STDERR_LIMIT = 200000;
const DEFAULT_STDOUT_LIMIT = 65536;

/** 读取文件尾部最多 maxBytes 字节（按 UTF-8 解码），失败返回空串。 */
function readTail(file, maxBytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.max(0, Math.min(size, maxBytes));
      if (!length) return '';
      const buf = Buffer.alloc(length);
      const bytes = fs.readSync(fd, buf, 0, length, size - length);
      return buf.subarray(0, bytes).toString('utf8');
    } finally { try { fs.closeSync(fd); } catch {} }
  } catch { return ''; }
}

/**
 * 执行一条命令并收集输出。
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @param {number} [options.timeoutMs=300000] 超时后 kill，等待 close，最多再等 5 秒
 * @param {string} [options.killSignal='SIGKILL'] 超时 kill 信号
 * @param {number} [options.stderrLimit=200000] stderr 保留字符数上限（留尾部）
 * @param {number} [options.stdoutLimit=65536] stdout 保留字符数上限（0=ignore）
 * @param {string|null} [options.stderrFile=null] stderr 重定向到该文件路径
 */
import { runBounded, transcodeBudget } from './resource-budget.js';

export function runFfmpeg(command, args, options = {}) {
  return runBounded(transcodeBudget, () => executeFfmpeg(command, args, options), { signal: options?.signal })
    .catch(error => ({ ok: false, status: null, signal: null, stdout: '', stderr: String(error?.message ?? error),
      error, code: error?.code ?? null, timedOut: false, spawnFailed: false, spawnThrew: false }));
}

function executeFfmpeg(command, args, options = {}) {
  const {
    timeoutMs = 300000,
    killSignal = 'SIGKILL',
    stderrLimit = DEFAULT_STDERR_LIMIT,
    stdoutLimit = DEFAULT_STDOUT_LIMIT,
    stderrFile = null,
  } = options || {};
  const base = () => ({
    ok: false,
    status: null,
    signal: null,
    stdout: '',
    stderr: '',
    error: null,
    code: null,
    timedOut: false,
    spawnFailed: false,
    spawnThrew: false,
  });
  return new Promise((resolve) => {
    let child;
    let errFd = null;
    let usingStderrFile = false;
    try {
      if (stderrFile) {
        try { errFd = fs.openSync(stderrFile, 'w'); usingStderrFile = errFd !== null; }
        catch { errFd = null; }
      }
      child = spawn(command, args, {
        windowsHide: true,
        stdio: [
          'ignore',
          stdoutLimit > 0 ? 'pipe' : 'ignore',
          stderrFile ? (usingStderrFile ? errFd : 'ignore') : 'pipe',
        ],
      });
    } catch (error) {
      if (errFd !== null) { try { fs.closeSync(errFd); } catch {} }
      resolve({ ...base(), error, code: error?.code ?? null, spawnFailed: true, spawnThrew: true });
      return;
    }
    if (errFd !== null) { try { fs.closeSync(errFd); } catch {} }
    let settled = false, timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    const finish = (patch) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ ...base(), stdout, stderr, ...patch });
    };
    timer = setTimeout(() => {
      timedOut = true;
      timer = setTimeout(() => finish({ timedOut: true }), 5000);
      try { child.kill(killSignal); } catch {}
    }, timeoutMs);
    if (stdoutLimit > 0 && child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        stdout += chunk;
        if (stdout.length > stdoutLimit) stdout = stdout.slice(-stdoutLimit);
      });
    }
    if (!stderrFile && child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (settled) return;
        stderr += chunk;
        if (stderr.length > stderrLimit) stderr = stderr.slice(-stderrLimit);
      });
    }
    child.on('error', (error) => {
      if (timedOut) return;
      finish({ error, code: error?.code ?? null, spawnFailed: true });
    });
    child.on('close', (status, signal) => {
      if (usingStderrFile) stderr = readTail(stderrFile, stderrLimit);
      if (timedOut) return finish({ timedOut: true });
      const code = status ?? null;
      finish({ status: code, signal: signal ?? null, ok: code === 0 });
    });
  });
}

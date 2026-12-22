// scripts/pwsh-runtime.mjs
// PowerShell 7（pwsh）的统一解析与缺失诊断。
// 不在导入时做任何探测：调用方在真正需要执行 PowerShell 时才解析，便于离线测试与延迟报错。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export const PS_PRELUDE = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';
export const PWSH7_MIN_MAJOR = 7;
export const DEFAULT_PWSH7_PATH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const VERSION_PROBE = '$PSVersionTable.PSVersion.ToString()';

function errorDetail(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  const code = error.code ? `${error.code}：` : '';
  return code + (error.message || String(error));
}

export function pwsh7MissingMessage(attempts = []) {
  const tried = (Array.isArray(attempts) ? attempts : [])
    .map((item) => `${item.source || '候选'}=${item.exe || '?'}（${item.reason || '不可用'}）`)
    .join('；');
  return `未找到可用的 PowerShell 7（pwsh）。${tried ? `已尝试：${tried}。` : ''}`
    + '请安装 PowerShell 7 并确保 pwsh 可执行，或设置 PWSH_EXE 指向 pwsh.exe。';
}

/**
 * 解析一个真正可运行的 PowerShell 7。
 * 顺序：PWSH_EXE（显式指定）→ 经典安装路径 → PATH 里的 pwsh。
 * WindowsApps 的 pwsh.exe 可能是应用执行别名，existsSync 不可靠，所以候选最终都靠真实版本探测确认。
 * 不回退 Windows PowerShell 5.1。
 */
export function resolvePwsh7(options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const runProbe = options.spawnSync || options.spawnSyncFn || spawnSync;
  const classicPath = options.classicPath === undefined ? DEFAULT_PWSH7_PATH : options.classicPath;
  const pathCommand = options.pathCommand || 'pwsh';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000;
  const envExe = String(env?.PWSH_EXE || '').trim();
  const candidates = [];
  if (envExe) candidates.push({ exe: envExe, source: 'PWSH_EXE', checkExists: false });
  if (classicPath) candidates.push({ exe: classicPath, source: '经典路径', checkExists: true });
  candidates.push({ exe: pathCommand, source: 'PATH', checkExists: false });

  const attempts = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const key = String(candidate.exe).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (candidate.checkExists) {
      let exists = false;
      try { exists = Boolean(existsSync(candidate.exe)); }
      catch (error) {
        attempts.push({ ...candidate, reason: `无法检查文件：${errorDetail(error)}` });
        continue;
      }
      if (!exists) {
        attempts.push({ ...candidate, reason: '文件不存在' });
        continue;
      }
    }
    let probe;
    try {
      probe = runProbe(candidate.exe, ['-NoProfile', '-NonInteractive', '-Command', VERSION_PROBE], {
        encoding: 'utf8', windowsHide: true, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      attempts.push({ ...candidate, reason: `无法执行：${errorDetail(error)}` });
      continue;
    }
    if (probe?.error) {
      attempts.push({ ...candidate, reason: `无法执行：${errorDetail(probe.error)}` });
      continue;
    }
    if (probe?.status !== 0) {
      const tail = String(probe?.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop();
      attempts.push({ ...candidate, reason: `版本探测退出码 ${probe?.status ?? '未知'}${tail ? `：${tail}` : ''}` });
      continue;
    }
    const version = String(probe?.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    const major = Number(version.split('.')[0]);
    if (!/^\d+\.\d+/.test(version) || !Number.isInteger(major) || major < PWSH7_MIN_MAJOR) {
      attempts.push({ ...candidate, reason: `不是 PowerShell 7+（探测输出：${version || '空'}）` });
      continue;
    }
    return { ok: true, exe: candidate.exe, source: candidate.source, major, version };
  }

  return {
    ok: false,
    error: 'PWSH7_MISSING',
    message: pwsh7MissingMessage(attempts),
    attempts,
  };
}

/** 解析失败时抛出带 code= PWSH7_MISSING 与已尝试清单的错误；成功时返回可执行路径。 */
export function requirePwsh7(options = {}) {
  const result = resolvePwsh7(options);
  if (!result.ok) {
    const error = new Error(result.message);
    error.code = result.error;
    error.attempts = result.attempts;
    throw error;
  }
  return result.exe;
}

// 兼容不同调用方的命名习惯。
export const findPwsh7 = resolvePwsh7;
export const resolvePwsh7Exe = requirePwsh7;

/** 把 PowerShell 的计数输出解析为非负整数；空输出/非数字直接报错，绝不当作 0。 */
export function parseProcessCount(output, label = '进程') {
  const text = String(output ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label}计数探针返回异常：${JSON.stringify(text.slice(0, 120))}`);
  }
  return Number(text);
}

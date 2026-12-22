// 统一的 ego-browser 子进程执行器与标记解析（2026-12-19 去重）
// 四个调用点原先各自 spawn(exe, ['nodejs']) 并处理超时/输出封顶/退出详情；
// 这里集中实现，调用点通过 options 保留各自原有上限与错误文案。
import { spawn } from 'node:child_process';
import { createBudget, runBounded } from './resource-budget.js';

const browserBudget = createBudget(2, 'browser');

// 各调用点显式传自己的原上限；默认取常用安全值，避免无意放大内存。
export const DEFAULT_OUT_LIMIT = 4000000;
export const DEFAULT_ERR_LIMIT = 4000000;
export const DEFAULT_EXIT_DETAIL_TAIL = 300;

function limitOf(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 从 out+err 的最后一条含 marker 的行解析 JSON（ego 的 console.log 有时落到 stderr）。 */
export function parseMarker(r, marker) {
  const combined = String(r?.out || '') + '\n' + String(r?.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

function withCode(result, code) {
  return code === undefined ? result : { ...result, code };
}

/**
 * @param {string} exe ego-browser 可执行文件
 * @param {string} script 从 stdin 喂给 ego 的 nodejs 脚本
 * @param {number} timeoutMs 超时毫秒
 * @param {object} [options]
 *   - outLimit / errLimit            stdout/stderr 尾部保留上限（默认 4MB/4MB）
 *   - timeoutMessage                超时文案，字符串或 (timeoutMs)=>string（默认 'ego 超时'）
 *   - timeoutCode / spawnErrorCode / errorEventCode  失败路径附加的 code（默认不加）
 *   - exitDetail                    非零退出时是否补充 code/signal + stderr 摘要（默认 true）
 *   - exitDetailTail                摘要尾部截断长度（默认 300）
 */
export function runEgo(exe, script, timeoutMs, options = {}) {
  const opts = options || {};
  const start = performance.now();
  const duration = Math.max(1, Math.min(2147483647, Math.floor(Number(timeoutMs)) || 1));
  const timeout = AbortSignal.timeout(duration);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const expired = () => withCode({ ok: false, out: '', err: timeoutMessage }, opts.timeoutCode);
  const timeoutMessage = typeof opts.timeoutMessage === 'function'
    ? String(opts.timeoutMessage(timeoutMs))
    : String(opts.timeoutMessage === undefined ? 'ego 超时' : opts.timeoutMessage);
  return runBounded(browserBudget, () => {
    const left = Math.ceil(duration - (performance.now() - start));
    return left <= 0 ? expired() : executeEgo(exe, script, left, opts, timeoutMessage);
  }, { signal, pending: 32 }).catch(error => timeout.aborted ? expired() :
    withCode({ ok: false, out: '', err: String(error?.message || error) }, error?.code || opts.errorEventCode));
}

function executeEgo(exe, script, timeoutMs, opts, timeoutMessage) {
  const outLimit = limitOf(opts.outLimit, DEFAULT_OUT_LIMIT);
  const errLimit = limitOf(opts.errLimit, DEFAULT_ERR_LIMIT);
  const exitDetail = opts.exitDetail !== false;
  const exitDetailTail = limitOf(opts.exitDetailTail, DEFAULT_EXIT_DETAIL_TAIL);
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) {
      resolve(withCode({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }, opts.spawnErrorCode));
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      finish(withCode({ ok: false, out, err: timeoutMessage }, opts.timeoutCode));
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > outLimit) out = out.slice(-outLimit); });
    child.stderr.on('data', (c) => { err += c; if (err.length > errLimit) err = err.slice(-errLimit); });
    child.on('error', (e) => finish(withCode({ ok: false, out, err: String(e && e.message ? e.message : e) }, opts.errorEventCode)));
    child.on('close', (code, signal) => {
      const ok = code === 0;
      if (!exitDetail) {
        finish({ ok, out, err, code });
        return;
      }
      let finalErr = err;
      if (!ok) {
        const trimmed = String(err || '').trim();
        const detail = 'ego 异常退出（code=' + String(code) + (signal ? ' signal=' + signal : '') + '）'
          + (trimmed ? '：' + trimmed.slice(-exitDetailTail) : '');
        finalErr = detail + (err ? '\n' + err : '');
      }
      finish({ ok, code, signal, out, err: finalErr });
    });
    try { child.stdin.write(script); child.stdin.end(); } catch { /* */ }
  });
}

export default { runEgo, parseMarker };

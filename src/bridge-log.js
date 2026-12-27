import fs from 'node:fs';
import path from 'node:path';

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
export const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志：内存计数器 + O(1) 追加，到上限 rename 到 .1。
 */
export function createCappedLogger(file, maxLines) {
  let lines = -1;
  return function append(text) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        let realSize = 0;
        try { realSize = fs.statSync(file).size; } catch {}
        if (realSize < 4096) {
          try { lines = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean).length; } catch { lines = 0; }
          if (lines <= maxLines) return;
        }
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。 */
export function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

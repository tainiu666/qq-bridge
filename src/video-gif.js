// 视频 → GIF（2026-11-25 新增）
//
// 为什么需要：QQ 对视频经常静默拦截（no receipt / 921 / highway），发出去群友也播不了。
// 主人定的规则是「发不出去就转 GIF 发，不许切片发一堆图」，所以 GIF 必须是能独立调用的能力，
// 也得能当 sendVideoToQQ 失败后的自动兜底。
//
// 体积策略：GIF 是个无底洞（480p/12fps/8 秒也能到 20MB），所以按「宽 → fps → 秒数」逐档退让，
// 一旦落到 maxBytes 以下就收工；实在退到最小还超，就返回超限而不是硬塞（QQ 图片上限 12MB）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from './voice-core.js';

const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');

export const GIF_DEFAULTS = Object.freeze({
  width: 480,
  fps: 12,
  maxSeconds: 8,
  maxBytes: 6 * 1024 * 1024,
  timeoutMs: 90000
});

function runFfmpeg(ffmpeg, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ ok: false, stderr: '', error: 'ffmpeg 启动失败：' + (error?.message ?? error) }); return; }
    let stderr = '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, stderr, error: 'ffmpeg 超时（' + Math.round(timeoutMs / 1000) + 's）' });
    }, timeoutMs);
    child.stderr.on('data', (c) => { stderr += c; if (stderr.length > 200000) stderr = stderr.slice(-200000); });
    child.on('error', (e) => finish({ ok: false, stderr, error: String(e?.message ?? e) }));
    child.on('close', (code) => finish({ ok: code === 0, code, stderr, error: code === 0 ? '' : 'ffmpeg 退出码 ' + code }));
  });
}

/** 从 ffmpeg stderr 里取 `Duration: HH:MM:SS.xx`。 */
function probeDuration(ffmpeg, inFile) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(ffmpeg, ['-hide_banner', '-i', inFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); }
    catch { resolve(0); return; }
    let buf = '';
    child.stderr.on('data', (c) => { buf += c; if (buf.length > 100000) buf = buf.slice(-100000); });
    child.on('close', () => {
      const m = /Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(buf);
      if (!m) { resolve(0); return; }
      resolve(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + (m[4] || '0')));
    });
    child.on('error', () => resolve(0));
  });
}

/**
 * 视频转 GIF。按 宽 → fps → 秒数 逐档降，直到体积落进 maxBytes。
 * @param {string} inputFile 本地视频路径
 * @param {object} [opts] width / fps / maxSeconds / maxBytes / startSec / dir / ffmpegPath / timeoutMs
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, width?:number, fps?:number, seconds?:number, attempts?:number, error?:string}>}
 */
export async function videoToGif(inputFile, opts = {}) {
  const inFile = String(inputFile || '').trim();
  if (!inFile) return { ok: false, error: '缺少视频路径' };
  if (!fs.existsSync(inFile)) return { ok: false, error: '视频不存在：' + inFile };
  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  if (!ffmpeg) return { ok: false, error: '找不到 ffmpeg（设置 config.json 的 socialV2.voice.ffmpegPath）' };
  const maxBytes = Number(opts.maxBytes) || GIF_DEFAULTS.maxBytes;
  const maxSeconds = Number(opts.maxSeconds) || GIF_DEFAULTS.maxSeconds;
  const startSec = Math.max(0, Number(opts.startSec) || 0);
  const outDir = String(opts.dir || path.join(STATE_DIR, 'gif-cache'));
  try { fs.mkdirSync(outDir, { recursive: true }); } catch {}
  const duration = await probeDuration(ffmpeg, inFile);
  const base = path.basename(inFile).replace(/\.[^.]+$/, '').replace(/[^0-9A-Za-z_-]+/g, '_').slice(0, 40) || 'video';
  const outFile = path.join(outDir, base + '-' + Date.now().toString(36) + '.gif');

  // 阶梯：先守住画质，超限再往下掉。每档都从 startSec 开始截 seconds 秒。
  const widths = [Number(opts.width) || GIF_DEFAULTS.width, 400, 320, 256];
  const fpss = [Number(opts.fps) || GIF_DEFAULTS.fps, 10, 8, 6];
  const secs = [maxSeconds, 6, 4, 3];
  let attempt = 0;
  let lastErr = '';
  for (const seconds of secs) {
    for (const fps of fpss) {
      for (const width of widths) {
        attempt += 1;
        const filter = 'fps=' + fps + ',scale=' + width + ':-2:flags=lanczos,split[a][b];'
          + '[a]palettegen=max_colors=128:stats_mode=diff[p];'
          + '[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle';
        const args = ['-hide_banner', '-y', '-ss', String(startSec), '-i', inFile, '-t', String(seconds),
          '-filter_complex', filter, '-loop', '0', outFile];
        const r = await runFfmpeg(ffmpeg, args, Number(opts.timeoutMs) || GIF_DEFAULTS.timeoutMs);
        if (!r.ok) { lastErr = r.error || 'ffmpeg 失败'; try { fs.unlinkSync(outFile); } catch {} continue; }
        let bytes = 0;
        try { bytes = fs.statSync(outFile).size; } catch {}
        if (!bytes) { lastErr = 'GIF 生成后为空'; continue; }
        if (bytes <= maxBytes) {
          return { ok: true, file: outFile, bytes, width, fps, seconds, attempts: attempt, duration };
        }
        lastErr = '档位 ' + width + 'px/' + fps + 'fps/' + seconds + 's 仍有 ' + (bytes / 1048576).toFixed(1) + 'MB';
        try { fs.unlinkSync(outFile); } catch {}
      }
      // 宽度已经退到最小还超，直接换更低 fps
    }
  }
  return { ok: false, error: '退到最小档仍超过 ' + (maxBytes / 1048576).toFixed(0) + 'MB：' + lastErr, attempts: attempt };
}

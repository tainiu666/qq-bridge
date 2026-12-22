// 通用 yt-dlp 视频下载通道（给 B 站以外、yt-dlp 原生支持的平台）。
//
// 为什么要有这个：原来除了 B 站走 yt-dlp，其它平台（微博/X/TikTok/IG/Reddit…）全压在一个
// 第三方解析站 dyxhsdownloader.com 上——要靠无头 Chrome 硬扛 Cloudflare、站点一改版就翻车，
// 日志里全是「解析超时 70s」「页面输入框没找到」「No data found」。
// 实测这些站 yt-dlp 本机就能直连（微博无 cookie 即可、X 带 cookies/x.txt 即可），
// 所以把「yt-dlp 优先、第三方站兜底」的顺序交给桥接，稳得多。
//
// 复用 bili-video.js 同一套思路：先只探元数据（--dump-single-json）判断时长/体积上限，
// 合格再真下载，1080p 封顶合并成 mp4。
import fs from 'node:fs';
import { resolveBiliPartUrl } from './bili-links.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { finalizeDownloadAsync } from "./media/finish-video.js";
import { buildYtDlpDownloadArgs, resolveFfmpegDir, YTDLP_FORMAT_1080P } from './ytdlp-merge.js';
import { buildYtDlpSectionArgs, resolveVideoClipRange } from './video-clip.js';
import { biliPartNumber, videoSourceId } from './video-delivery.js';
import { xVideoNumber } from './x-video-fx.js';

export const YTDLP_LIMITS = Object.freeze({
  maxDurationSec: 600,          // 10 分钟
  maxBytes: 100 * 1024 * 1024,  // 100MB
  timeoutMs: 300000             // 下载硬超时 5 分钟
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REFERERS = {
  bilibili: 'https://www.bilibili.com/',
  douyin: 'https://www.douyin.com/',
  weibo: 'https://weibo.com/',
  xiaohongshu: 'https://www.xiaohongshu.com/',
  kuaishou: 'https://www.kuaishou.com/'
};

/**
 * url -> yt-dlp 有原生提取器的平台键。
 * 快手、小红书没有原生提取器，返回 ''（这两种继续走第三方站）。
 */
export function ytdlpPlatform(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); }
  catch { const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(raw); host = (m ? m[1] : raw).toLowerCase(); }
  const has = (d) => host === d || host.endsWith('.' + d);
  if (has('bilibili.com') || has('b23.tv') || has('bili2233.cn')) return 'bilibili';
  if (has('douyin.com') || has('iesdouyin.com')) return 'douyin';
  if (has('weibo.com') || has('weibo.cn') || has('t.cn')) return 'weibo';
  if (has('tiktok.com')) return 'tiktok';
  if (has('instagram.com')) return 'instagram';
  if (has('x.com') || has('twitter.com')) return 'x';
  if (has('reddit.com')) return 'reddit';
  return '';
}

function run(cmd, args, { timeoutMs = YTDLP_LIMITS.timeoutMs } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ ok: false, out: '', err: '启动失败：' + (error?.message ?? error) }); return; }
    let out = '', err = '', settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, out, err: '超时（' + Math.round(timeoutMs / 1000) + 's）' });
    }, timeoutMs);
    child.stdout?.on('data', (c) => { out += c; if (out.length > 200000) out = out.slice(-200000); });
    child.stderr?.on('data', (c) => { err += c; if (err.length > 200000) err = err.slice(-200000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e?.message ?? e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
  });
}

/**
 * 用 yt-dlp 下载一条视频。
 * @param {string} url
 * @param {object} opts { dir, python, cookieFile, referer, maxBytes, maxDurationSec, timeoutMs, ffmpegPath }
 * @returns {Promise<{ok:boolean, file?:string, title?:string, uploader?:string, durationSec?:number, bytes?:number, platform?:string, stage?:string, error?:string}>}
 */
// 2026-11-22：yt-dlp 的 stderr 里混着 Python 弃用等警告，旧的"取最后两行"会把真实 ERROR 顶掉。
// 这里优先取 ERROR: 行；没有就过滤掉弃用/警告后再取尾部。
function pickYtDlpError(raw, fallback) {
  const lines = String(raw || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const errors = lines.filter((l) => /^ERROR:/i.test(l));
  if (errors.length) return errors.join(' / ').slice(0, 220);
  const clean = lines.filter((l) => !/Deprecated|deprecated|WARNING|Python version/i.test(l));
  const tail = clean.slice(-2).join(' / ');
  return (tail || fallback || '未知错误').slice(0, 220);
}

export async function downloadWithYtDlp(url, opts = {}) {
  let target = String(url || '').trim();
  const outDir = String(opts.dir || '').trim();
  const py = String(opts.python || '').trim();
  if (!target) return { ok: false, error: '缺少链接' };
  if (!outDir) return { ok: false, error: '缺少下载目录' };
  if (!py) return { ok: false, error: '缺少 python 路径' };
  if (!fs.existsSync(py)) return { ok: false, error: 'python 不存在：' + py };
  fs.mkdirSync(outDir, { recursive: true });

  try { target = await resolveBiliPartUrl(target); }
  catch { return { ok: false, stage: 'probe', error: '无法核对短链指定的 B 站分 P，请提供带 p 参数的 BV 播放页链接' }; }
  const plat = ytdlpPlatform(target);
  // 【2026-12-10 修·无声视频】和 bili-video.js 同一个坑：ffmpeg 不在 PATH 上，
  // 不传 --ffmpeg-location 时 yt-dlp 只留下纯视频分片（退出码 0、WARNING 被 --no-warnings 吞掉）。
  const ffmpegDir = resolveFfmpegDir(opts.ffmpegPath);
  const runYtDlp = opts.runYtDlp || run;
  const runSync = opts.runSync;
  const finalize = opts.finalize || finalizeDownloadAsync;
  const requireAudio = opts.requireAudio === true;
  const maxBytes = Number(opts.maxBytes) || YTDLP_LIMITS.maxBytes;
  const maxDurationSec = Number(opts.maxDurationSec) || YTDLP_LIMITS.maxDurationSec;
  const requestedSection = opts.section && typeof opts.section === 'object' ? opts.section : null;
  const prefix = ['-m', 'yt_dlp'];

  // cookie：传进来先复制成临时副本再喂给 yt-dlp（它退出会回写 --cookies 文件，绝不能污染真 cookie 库）
  let ckArgs = [];
  let ckTemp = '';
  const ckSrc = String(opts.cookieFile || '').trim();
  if (ckSrc && fs.existsSync(ckSrc)) {
    try {
      ckTemp = path.join(outDir, '.ck-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.txt');
      fs.copyFileSync(ckSrc, ckTemp);
      ckArgs = ['--cookies', ckTemp];
    } catch { ckArgs = []; ckTemp = ''; }
  }
  const referer = opts.referer !== undefined ? String(opts.referer || '') : (REFERERS[plat] || '');
  const common = [...prefix, '--no-playlist', '--no-warnings', '--retries', '3', '--socket-timeout', '30', ...ckArgs, '--user-agent', UA];
  if (referer) common.push('--referer', referer);

  try {
    // ① 只探元数据（不下载正文）
    const probe = await runYtDlp(py, [...common, '--skip-download', '--dump-single-json', target], { timeoutMs: 60000 });
    if (!probe.ok) {
      return { ok: false, stage: 'probe', error: pickYtDlpError(probe.err, '探元数据失败') };
    }
    let meta = null;
    try { const line = probe.out.split('\n').reverse().find((l) => l.trim().startsWith('{')); meta = line ? JSON.parse(line) : null; } catch { meta = null; }
    if (!meta) return { ok: false, stage: 'probe', error: '拿不到视频元数据（可能需要登录 / 地区限制 / 已删除）' };

    const requestedPart = biliPartNumber(target);
    const actualPart = Number(/_p(\d+)$/.exec(String(meta.id || ''))?.[1]) || biliPartNumber(meta.webpage_url);
    if (requestedPart && actualPart !== requestedPart) {
      return { ok: false, stage: 'probe', error: '下载器未能确认链接指定的 B 站分 P' };
    }
    if (plat === 'x' && xVideoNumber(target) > 0 && xVideoNumber(meta.webpage_url) > 0
      && xVideoNumber(meta.webpage_url) !== xVideoNumber(target)) {
      return { ok: false, stage: 'probe', error: '下载器识别的 X 视频位次与链接不符' };
    }
    const durationValue = Number(meta.duration) || 0;
    const durationSec = Math.round(durationValue);
    const title = String(meta.title || '').slice(0, 120);
    const uploader = String(meta.uploader || meta.channel || meta.creator || '').trim().slice(0, 40);
    const section = requestedSection
      ? resolveVideoClipRange({ ...requestedSection, durationSec: durationValue })
      : null;
    if (section && !section.ok) return { ok: false, stage: 'clip', title, durationSec, error: section.error };
    if (!section && durationSec && durationSec > maxDurationSec) {
      return { ok: false, stage: 'limit', title, durationSec, error: '视频 ' + Math.floor(durationSec / 60) + ' 分 ' + (durationSec % 60) + ' 秒，超过 ' + (maxDurationSec / 60) + ' 分钟上限' };
    }
    const approxBytes = Number(meta.filesize || meta.filesize_approx || 0);
    const estimatedBytes = section && durationSec > 0 ? approxBytes * section.seconds / durationSec : approxBytes;
    if (estimatedBytes && estimatedBytes > maxBytes) {
      return { ok: false, stage: 'limit', title, durationSec, bytes: estimatedBytes, error: '预估片段 ' + (estimatedBytes / 1048576).toFixed(0) + 'MB，超过 ' + (maxBytes / 1048576).toFixed(0) + 'MB 上限' };
    }

    // ② 真下载：mp4 合并，1080p 封顶（再高对 QQ 没意义还慢）
    const uniq = Math.random().toString(36).slice(2, 8);
    const tpl = path.join(outDir, 'yt-' + (plat || 'v') + '-' + Date.now() + '-' + uniq + '.%(ext)s');
    const dl = await runYtDlp(py, buildYtDlpDownloadArgs({
      prefix: [],
      commonArgs: [...common, '--no-progress'],
      extraArgs: section ? buildYtDlpSectionArgs(section) : [],
      format: YTDLP_FORMAT_1080P,
      ffmpegDir,
      output: tpl,
      url: target,
    }), { timeoutMs: Number(opts.timeoutMs) || YTDLP_LIMITS.timeoutMs });
    if (!dl.ok) {
      if (section) {
        const base = path.basename(tpl).replace('.%(ext)s', '');
        for (const name of fs.readdirSync(outDir)) {
          if (name.startsWith(base + '.')) { try { fs.unlinkSync(path.join(outDir, name)); } catch {} }
        }
      }
      return { ok: false, stage: 'download', title, durationSec, error: pickYtDlpError(dl.err, '下载失败') };
    }
    // 【2026-12-10 修】交给 finalizeDownload：优先合并好的成品，没有就把纯视频分片
    // 和纯音频分片 -c copy 拼起来，最后 ffprobe 验一次音轨（audio=false 时调用方回落地三方站）。
    const base = path.basename(tpl).replace('.%(ext)s', '');
    const fin = await finalize(outDir, base, { ffmpegDir, requireAudio, log: () => {}, ...(runSync ? { run: runSync } : {}) });
    if (section) {
      for (const name of fs.readdirSync(outDir)) {
        if (name.startsWith(base + '.') && name !== path.basename(fin.file || '')) {
          try { fs.unlinkSync(path.join(outDir, name)); } catch {}
        }
      }
    }
    if (!fin.file) {
      const audioFailure = requireAudio && (fin.mergeFailed || fin.expectedAudio || fin.audio !== true);
      return {
        ok: false,
        stage: audioFailure ? 'audio' : 'download',
        title,
        durationSec,
        error: audioFailure
          ? (fin.expectedAudio ? '下载分片合并失败或无法确认音轨' : '无法确认下载成品音轨')
          : '下载命令成功但找不到输出文件',
      };
    }
    if (requireAudio && fin.audio !== true) {
      try { fs.unlinkSync(fin.file); } catch {}
      return {
        ok: false,
        stage: 'audio',
        title,
        durationSec,
        error: fin.audio === false ? '下载成品没有音轨，拒绝交给发送链路' : '无法确认下载成品音轨，拒绝交给发送链路',
      };
    }
    const file = fin.file;
    const bytes = fin.bytes;
    if (bytes > maxBytes) {
      try { fs.unlinkSync(file); } catch {}
      return { ok: false, stage: 'limit', title, durationSec, bytes, error: '实际 ' + (bytes / 1048576).toFixed(0) + 'MB，超过上限，已删' };
    }
    const indexedMedia = plat === 'x' && xVideoNumber(target) > 0 || biliPartNumber(target) > 1;
    const xFormats = Array.isArray(meta.formats) ? meta.formats : [];
    const asGif = plat === 'x' && [meta.url, ...xFormats.map((entry) => entry?.url)]
      .some((url) => videoSourceId(url).startsWith('x-gif:'));
    return { ok: true, file, title, uploader, durationSec: section ? Math.round(section.seconds) : durationSec,
      sourceDurationSec: durationValue, clipStartSec: section?.startSec, clipSeconds: section?.seconds, bytes, platform: plat,
      sourceUrl: indexedMedia ? target : (meta.webpage_url || meta.original_url || target), asGif };
  } finally {
    if (ckTemp) { try { fs.unlinkSync(ckTemp); } catch {} }
  }
}

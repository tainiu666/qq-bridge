// 外链视频取流（B站 / 抖音 / YouTube …）→ 交给 video-frames.js 抽帧。
//
// 为什么单独一层：`videoToFrameGrid()` 只吃 Buffer（它本来是处理 QQ 视频缓存的），
// 而智能体想「看」的是网页上的视频，中间这段「取流」用 yt-dlp 完成。
//
// 为什么走 stdout 流式（`-o -`）而不是让 yt-dlp 落盘：
//   1. 本机 yt-dlp 写 `.part` 文件会被外部写入拦掉（Temp 与 state 两个目录都实测 WriteFile
//      Permission denied，而同目录下 node 自己写同名文件正常）——落盘路线在这台机器上不可用；
//   2. 抽帧只要画面不要音轨，所以单流（bv*）就够，不需要 ffmpeg 合并，正好可以 `-o -`；
//   3. 不落盘还省掉临时目录清理。
//
// 安全：地址先过 safe-fetch 的 validateFetchUrl（挡内网/本机/带凭据 URL），
// 全程 spawn 参数数组，不拼 shell 字符串。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { resolveBiliPartUrl } from './bili-links.js';
import os from 'node:os';
import path from 'node:path';
import { validateFetchUrl, safeFetch, safeFetchRawBuffer } from './safe-fetch.js';
import { resolveFfmpeg } from './voice-core.js';
import { biliPartNumber } from './video-delivery.js';

export const DOWNLOAD_DEFAULTS = {
  maxBytes: 40 * 1024 * 1024,
  timeoutMs: 150000,
  maxHeight: 480
};

function ytdlpCandidates(extra) {
  const list = [];
  const push = (p) => { const s = String(p || '').trim(); if (s && !list.includes(s)) list.push(s); };
  push(extra);
  push(process.env.YTDLP_PATH);
  // 2026-10-30 挪进桥接自带目录，工作区不再留 exe
  // 2026-11-12：tools/yt-dlp.exe（PyInstaller 单文件）在本机彻底起不来 ——
  // 换了 3 个可写 TMP 都报 "[PYI-xxxx:ERROR] Could not create temporary directory!"，
  // 是解包失败不是环境问题。改用 python -m yt_dlp（和唱歌/下载链路同一个 venv，版本 2026.10.21）。
  push(process.env.SING_DEMUCS_PY);
  push('F:/tts/gsv/Scripts/python.exe');
  push('E:/qq-bridge/tools/yt-dlp.exe');
  push('E:/qq-bridge/tools/yt-dlp');
  push('E:/program/tools/yt-dlp.exe');
  push('E:/program/tools/yt-dlp');
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    push(path.join(dir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'));
  }
  push('yt-dlp');
  return list;
}

// 候选是否真能跑（--version 能吐出版本号），按路径缓存，避免每次下载都重新探。
const ytdlpProbeCache = new Map();
/** 这个路径是不是 python（需要用 -m yt_dlp 调）。 */
export function isPythonYtDlp(exe) {
  return /python(\.exe)?$/i.test(path.basename(String(exe || '').trim()));
}
function ytdlpRuns(candidate) {
  if (candidate === 'yt-dlp') return true; // 交给 PATH，由调用处报错
  if (ytdlpProbeCache.has(candidate)) return ytdlpProbeCache.get(candidate);
  let ok = false;
  try {
    if (!fs.existsSync(candidate)) { ytdlpProbeCache.set(candidate, false); return false; }
    const tmp = safeTempDir();
    const args = isPythonYtDlp(candidate) ? ['-m', 'yt_dlp', '--version'] : ['--version'];
    const r = spawnSync(candidate, args, {
      encoding: 'utf8', timeout: 60000, windowsHide: true,
      env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, PYTHONIOENCODING: 'utf-8' }
    });
    // 版本号形如 2026.10.21；只看退出码会把「能启动但报错」当成可用
    ok = r.status === 0 && /\d{4}\.\d{1,2}\.\d{1,2}/.test(String(r.stdout || ''));
  } catch { ok = false; }
  ytdlpProbeCache.set(candidate, ok);
  return ok;
}

export function resolveYtDlp(extra) {
  const candidates = ytdlpCandidates(extra);
  for (const candidate of candidates) {
    if (candidate === 'yt-dlp') return candidate; // 交给 PATH
    if (ytdlpRuns(candidate)) return candidate;
  }
  return 'yt-dlp';
}

/** 挑一个真能写的临时目录（桥接继承的 TMP 可能是坏的，os.tmpdir() 会原样返回它）。
 *  2026-10-31 导出给 video-frames.js 复用：那边原本裸 os.tmpdir()+mkdtempSync，
 *  TMP 坏掉时直接抛 ENOENT，把整个抽帧请求打成 500。 */
export function safeTempDir() {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : null,
    'C:/Windows/Temp',
    os.tmpdir()
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {}
  }
  return os.tmpdir();
}

/** 跑 yt-dlp，把 stdout 当媒体流收进 Buffer（超上限就掐断）。 */
function runYtDlpBuffer(exe, args, { timeoutMs, maxBytes }) {
  return new Promise((resolve) => {
    let child;
    try {
      // PyInstaller 版 yt-dlp 启动时要建 _MEI 临时目录，桥接进程继承来的 TMP 不可靠，
      // 显式给一个验过可写的目录（否则报 “Could not create temporary directory!”）。
      const tmpDir = safeTempDir();
      child = spawn(exe, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir, PYTHONIOENCODING: 'utf-8' }
      });
    } catch (error) {
      resolve({ ok: false, error: `yt-dlp 启动失败：${error?.message ?? error}` });
      return;
    }
    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    let truncated = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(payload);
    };
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: `下载超时（${Math.round(timeoutMs / 1000)}s）`, buffer: Buffer.concat(chunks), stderr });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        const keep = Math.max(0, chunk.length - (size - maxBytes));
        if (keep > 0) chunks.push(chunk.subarray(0, keep));
        truncated = true;
        try { child.kill('SIGKILL'); } catch {}
        // 【2026-11-18 修·P2】原来截断也返回 ok:true：半截 mp4 尾部没有 moov/frag 收尾，
        // 抽帧大概率整体失败或只出前几帧，而上层拿到的是「成功」——错误归因跑到抽帧阶段，
        // 看起来像「视频坏了」。改成明确失败，让唯一调用方按 ok 分支就能区分。
        finish({ ok: false, truncated: true, bytes: size, buffer: Buffer.concat(chunks), stderr, error: `视频超过上限 ${Math.round(maxBytes / 1048576)}MB，已在下载途中截断（半截文件没有收尾，抽帧读不了）` });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (error) => finish({ ok: false, error: `yt-dlp 异常：${error?.message ?? error}`, stderr }));
    child.on('close', (code) => {
      finish({ ok: code === 0, code, buffer: Buffer.concat(chunks), stderr, truncated });
    });
  });
}

/**
 * 下载一个公开视频的「画面」（不含音轨）到内存。
 * @param {string} url
 * @param {object} [opts] maxBytes / maxHeight / cookiesFromBrowser / cookiesFile / ytdlpPath / ffmpegPath / timeoutMs
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, bytes?:number, title?:string, error?:string, note?:string}>}
 */
/**
 * B站视频直连取流。
 * 不走 yt-dlp：本机对外部 exe 的文件写入被拦（.part 写不进、PyInstaller 解不出 _MEI），
 * 而 playurl 接口匿名就给 mp4 直链（qn=32 即 480P），带 Referer 就能直接下。
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, bytes?:number, title?:string, error?:string, note?:string}>}
 */
async function bilibiliDirect(id, { maxBytes, maxHeight, page }) {
  const asText = (raw) => (typeof raw === 'string' ? raw : String(raw?.body ?? raw?.text ?? ''));
  try {
    const isBv = /^BV/i.test(id);
    const viewUrl = isBv
      ? `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(id)}`
      : `https://api.bilibili.com/x/web-interface/view?aid=${encodeURIComponent(id.replace(/^av/i, ''))}`;
    const view = JSON.parse(asText(await safeFetch(viewUrl, 200000)));
    if (view?.code !== 0) return { ok: false, error: `B站接口返回 ${view?.code}：${view?.message || '未知'}` };
    const data = view.data || {};
    const bvid = data.bvid;
    const cid = page === 1
      ? data.cid || data.pages?.[0]?.cid
      : data.pages?.find((entry) => Number(entry.page) === page)?.cid;
    if (!bvid || !cid) return { ok: false, error: 'B站接口没有给出 bvid/cid' };
    const qn = Number(maxHeight) >= 720 ? 64 : 32;
    const playUrl = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=${qn}&fnval=1&platform=html5&high_quality=1`;
    const play = JSON.parse(asText(await safeFetch(playUrl, 200000)));
    if (play?.code !== 0) return { ok: false, error: `B站 playurl 返回 ${play?.code}：${play?.message || '未知'}` };
    const durl = play.data?.durl;
    if (!Array.isArray(durl) || !durl.length) {
      return { ok: false, error: 'B站没有给出可直连的 mp4 流（可能需要登录态/大会员，或视频是付费/番剧内容）' };
    }
    const seg = durl[0];
    const raw = await safeFetchRawBuffer(seg.url, Math.min(maxBytes, Number(seg.size) || maxBytes), { referer: 'https://www.bilibili.com' });
    const buffer = Buffer.isBuffer(raw) ? raw : raw?.buffer;
    if (!buffer?.length) return { ok: false, error: 'B站直链下载不到数据' };
    return {
      ok: true,
      buffer,
      mimeType: 'video/mp4',
      bytes: buffer.length,
      title: String(data.title || '').slice(0, 120) || undefined,
      note: [`B站直连 ${qn === 64 ? '720P' : '480P'}`, durl.length > 1 ? `只取了第 1/${durl.length} 段` : '', '只取画面不含音轨'].filter(Boolean).join('；')
    };
  } catch (error) {
    return { ok: false, error: `B站直连取流失败：${error?.message ?? error}` };
  }
}

/** 从链接里认出 B站视频号（BVxxxx 或 av123）。 */
function bilibiliId(url) {
  const s = String(url || '');
  const m = /bilibili\.com\/video\/(BV[0-9A-Za-z]{10})/i.exec(s);
  if (m) return m[1];
  const a = /bilibili\.com\/video\/av(\d+)/i.exec(s);
  if (a) return `av${a[1]}`;
  return null;
}

export async function downloadVideo(url, opts = {}) {
  const o = { ...DOWNLOAD_DEFAULTS, ...opts };
  const maxBytes = Math.max(1024 * 1024, Math.min(512 * 1024 * 1024, Number(o.maxBytes) || DOWNLOAD_DEFAULTS.maxBytes));
  const timeoutMs = Math.max(20000, Math.min(600000, Number(o.timeoutMs) || DOWNLOAD_DEFAULTS.timeoutMs));
  const height = Math.max(144, Math.min(1080, Number(o.maxHeight) || DOWNLOAD_DEFAULTS.maxHeight));

  // validateFetchUrl 返回 { url, ip, addresses }，被拒绝时是 throw —— 两件事都不能当成字符串/null。
  let checked;
  try {
    checked = await validateFetchUrl(String(url ?? ''));
  } catch (error) {
    return { ok: false, error: `URL 被拒绝：${error?.message ?? error}` };
  }
  let target = typeof checked === 'string' ? checked : String(checked?.url ?? '');
  if (!target) return { ok: false, error: 'URL 不合法或指向内网/本机地址（已拒绝）' };

  // B站优先走官方接口直连（不依赖外部 exe，也就绕开了本机对 yt-dlp 的写入拦截）。
  try { target = await resolveBiliPartUrl(target); }
  catch { return { ok: false, stage: 'probe', error: '无法核对短链指定的 B 站分 P，请提供带 p 参数的 BV 播放页链接' }; }
  let biliError = null;
  const bili = bilibiliId(target);
  if (bili) {
    const page = biliPartNumber(target) ?? 1;
    const direct = await bilibiliDirect(bili, { maxBytes, maxHeight: height, page });
    if (direct.ok) return direct;
    biliError = direct.error;
  }

  const exe = resolveYtDlp(o.ytdlpPath);
  const ffmpeg = resolveFfmpeg({ ffmpegPath: o.ffmpegPath ?? null });
  // python 形态要走模块入口：python -m yt_dlp
  const pyPrefix = isPythonYtDlp(exe) ? ['-m', 'yt_dlp'] : [];

  const args = [
    ...pyPrefix,
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-cache-dir',
    '--no-part',
    '--socket-timeout', '15',
    '--retries', '2',
    // 只要画面：先挑 ≤height 的纯视频流，退而求其次取整体流。
    '-f', `bv*[height<=${height}]/b[height<=${height}]/bv*/b`,
    '-o', '-'
  ];
  if (ffmpeg) args.push('--ffmpeg-location', ffmpeg);
  // 【2026-11-24】有 cookie 文件时不再叠浏览器名：yt-dlp 会先去解浏览器 cookie 库，
  // 新版 Edge/Chrome 的 App-Bound 加密直接 DPAPI 报错，把整条命令带死（issue 10927）。
  if (o.cookiesFile) args.push('--cookies', String(o.cookiesFile));
  else if (o.cookiesFromBrowser) args.push('--cookies-from-browser', String(o.cookiesFromBrowser));
  args.push(target);

  const res = await runYtDlpBuffer(exe, args, { timeoutMs, maxBytes });
  const tail = String(res.stderr || res.error || '')
    .split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' ');
  if (!res.ok) {
    const needsLogin = /sign in|login|cookies|premium|Requested format is not available|会员|登录|大会员/i.test(tail);
    return {
      ok: false,
      error: `下载失败：${tail.slice(-300) || '未知原因'}`,
      note: [biliError ? `B站直连也失败了：${biliError}` : '', needsLogin ? '该站点需要登录态/更高权限（B站 1080P、抖音等），可传 cookiesFromBrowser 参数指定已登录的浏览器' : ''].filter(Boolean).join('；') || undefined
    };
  }
  const buffer = res.buffer || Buffer.alloc(0);
  if (!buffer.length) return { ok: false, error: '下载完成但没有拿到数据（可能被站点降级成空流）' };
  if (buffer.length < 1024) return { ok: false, error: `下载数据过小（${buffer.length} 字节），不是有效视频` };
  const isMp4 = buffer.subarray(4, 8).toString('latin1') === 'ftyp';
  return {
    ok: true,
    buffer,
    mimeType: isMp4 ? 'video/mp4' : 'application/octet-stream',
    bytes: buffer.length,
    note: [res.truncated ? `已截断到上限 ${Math.round(maxBytes / 1024 / 1024)}MB` : '', '只取画面不含音轨'].filter(Boolean).join('；')
  };
}

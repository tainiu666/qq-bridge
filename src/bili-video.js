// B站分享 → 自动回传视频。
//
// 为什么需要：2026-11-12 主人要求「我发她 B 站链接或 QQ 小程序分享，她自己去 B 站把视频
// 下载下来发出来」。核实过三端都支持：
//   · SnowLuma 原生支持 video 段（MAX_VIDEO_SIZE=1536MB，走 highway 上传主视频 + 自动缩略图，
//     group businessType=21 / private=11，超限还会自动降级成 file 段）；
//   · yt-dlp 2026.10.21 已装，B 站支持完善；
//   · 缺的只是「识别链接」—— bridge 里原来是 0 处。
//
// 主人 2026-11-12 定的规矩：私聊群聊都自动、群里不用问直接发、≤10 分钟 且 ≤100MB。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { downloadViaDyx, siteDownloadUrl } from './dyx-video.js';

export const BILI_LIMITS = Object.freeze({
  maxDurationSec: 600,          // 10 分钟
  maxBytes: 100 * 1024 * 1024,  // 100MB
  timeoutMs: 300000,            // 下载硬超时 5 分钟
  keepDays: 1                   // 落盘文件保留 1 天（2026-11-12 主人要求：缓存一律只留一天）
});

// b23.tv 短链 / BV 号 / av 号 / 带参数的播放页
const BILI_RE = /(?:https?:\/\/)?(?:b23\.tv\/[0-9A-Za-z]+|(?:www\.|m\.)?bilibili\.com\/video\/(?:BV[0-9A-Za-z]{8,12}|av\d+)[^\s"'<>]*)/gi;

/** B 站自己那条链路只认这两个域。 */
const BILI_HOSTS = Object.freeze(['bilibili.com', 'b23.tv']);

/** 多平台链路认的域（和 bridge.js 里的 DYX_PLATFORM_RE 保持一致）。 */
export const VIDEO_HOST_SUFFIXES = Object.freeze([
  'bilibili.com', 'b23.tv', 'douyin.com', 'iesdouyin.com', 'xiaohongshu.com', 'xhslink.com',
  'kuaishou.com', 'weibo.com', 'weibo.cn', 't.cn', 'tiktok.com', 'instagram.com',
  'x.com', 'twitter.com', 'reddit.com'
]);

// 【2026-11-17 修·P1】链接被「@提及 / 右括号 / 中文标点」污染。
// 实测日志里出现过 https://x.com/...&s=20@欧鲸鲸 和 https://weibo.com/...newtitle]：
// QQ 的 @ 文本、卡片尾括号会直接粘在链接后面被一起丢给解析站点，站点当然抓不到。
const URL_CUT_RE = /[\s@"'<>\[\]()（）【】「」，。、；：！？]/;
const URL_TAIL_RE = /[.,;:!?'"”’]+$/;

/**
 * 把一段疑似链接净化成可用的 URL。
 * 截断到第一个分隔符 → 去尾部标点 → 解析校验 → 域白名单。
 * 返回空串表示「这压根不是能用的视频链接」。
 */
export function sanitizeVideoUrl(raw, opts = {}) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  else if (!/^https?:/i.test(s)) s = 'https://' + s;
  const cut = s.search(URL_CUT_RE);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(URL_TAIL_RE, '');
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  if (!/^https?:$/i.test(u.protocol)) return '';
  const host = String(u.hostname || '').toLowerCase();
  if (!host) return '';
  const allow = Array.isArray(opts.hosts) && opts.hosts.length ? opts.hosts : VIDEO_HOST_SUFFIXES;
  const ok = allow.some((h) => host === h || host.endsWith('.' + h));
  if (!ok) return '';
  u.hash = '';
  return u.toString();
}

/** 从纯文本里提取 B 站链接（已净化、去重、补全 https）。 */
export function extractBiliUrls(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const out = [];
  for (const m of s.matchAll(BILI_RE)) {
    const raw = m[0].trim();
    const u = sanitizeVideoUrl(raw, { hosts: BILI_HOSTS });
    if (!u) {
      if (raw) console.warn('[video] B 站链接被丢弃（净化失败）：' + String(raw).slice(0, 90));
      continue;
    }
    if (u !== raw) console.warn('[video] URL 已净化 raw=' + String(raw).slice(0, 90) + ' clean=' + u.slice(0, 90));
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, 3);
}

/**
 * 从 QQ 消息段里提取 B 站链接。
 * QQ 小程序/结构化分享是 { type:'json', data:{ data:'<json字符串>' } }，
 * ark 卡片在 { type:'ark' }；两种都可能带 jumpUrl / url / qqdocurl / meta.detail_1。
 * 这里不深挖业务字段，直接把整段序列化后跑同一套正则 —— 省得跟着卡片结构改。
 */
export function extractBiliUrlsFromSegments(segments) {
  if (!Array.isArray(segments)) return [];
  const bag = [];
  for (const seg of segments) {
    if (!seg) continue;
    const t = String(seg.type || '');
    if (!/json|ark|xml|text/i.test(t)) continue;
    try { bag.push(JSON.stringify(seg.data ?? seg)); } catch { bag.push(String(seg.data ?? '')); }
  }
  const urls = [];
  for (const b of bag) for (const u of extractBiliUrls(b)) if (!urls.includes(u)) urls.push(u);
  return urls.slice(0, 3);
}

/** 从链接里取 BV/av 号（缓存键）。取不到就用链接本身哈希。 */
export function biliVideoId(url) {
  const m = /\/(BV[0-9A-Za-z]{8,12}|av\d+)/i.exec(String(url ?? ''));
  if (m) return m[1];
  const b23 = /b23\.tv\/([0-9A-Za-z]+)/i.exec(String(url ?? ''));
  if (b23) return 'b23_' + b23[1];
  return '';
}

/** yt-dlp 的 stderr 里混着 Python 弃用等 WARNING，旧的「取最后两行」会把真实 ERROR 顶掉
 *  （2026-11-24 实测：群里看到的失败原因变成 "Deprecated Feature: Support for Python version 3.10…"）。
 *  这里先剔掉警告行，再优先挑带 ERROR: 的行。 */
export function pickBiliError(stderr, fallback = '下载失败') {
  const lines = String(stderr || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !/^(Deprecated Feature|WARNING|\[warning\])/i.test(s))
    .filter((s) => !/has been deprecated|Please update to Python/i.test(s));
  if (!lines.length) return String(fallback).slice(0, 220);
  const errs = lines.filter((s) => /ERROR:/i.test(s));
  const pick = (errs.length ? errs : lines).slice(-2).join(' / ');
  return (pick || String(fallback)).slice(0, 220);
}

/** B 站 2026-11 起会把部分视频直链下发到 PCDN 边缘域（*.edge.mountaintoys.cn:4483）。
 *  这类域只在运营商内网 DNS 里有记录，公网/代理链路一律 TLS 握手失败
 *  （实测 EOF occurred in violation of protocol, _ssl.c:1007，yt-dlp 白跑 10 次重试 0 字节）。
 *  命中就直接换第三方下载代理，省掉那几分钟。 */
export function deadPcdnHost(meta) {
  const hosts = [];
  const push = (u) => {
    const s = String(u || '');
    if (!s) return;
    try { hosts.push(new URL(s).hostname); } catch {}
  };
  for (const f of Array.isArray(meta?.formats) ? meta.formats : []) {
    push(f?.url);
    push(f?.fragment_base_url);
  }
  push(meta?.url);
  const hit = hosts.find((h) => /(^|\.)mountaintoys\.cn$/i.test(h));
  return hit || '';
}

function run(cmd, args, { timeoutMs = BILI_LIMITS.timeoutMs } = {}) {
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
 * 用 yt-dlp 下载 B 站视频。
 * 返回 { ok, file, title, durationSec, bytes, error }。
 * 先「只探元数据」再决定要不要真下：超 10 分钟的连字节都不浪费。
 */
export async function downloadBiliVideo(url, { dir, python, referer = 'https://www.bilibili.com/', log } = {}) {
  const say = typeof log === 'function' ? log : (m) => console.warn(m);
  const outDir = String(dir || '').trim();
  const py = String(python || '').trim();
  if (!outDir) return { ok: false, error: '缺少下载目录' };
  if (!py) return { ok: false, error: '缺少 python 路径' };
  if (!fs.existsSync(py)) return { ok: false, error: 'python 不存在：' + py };
  // 【2026-11-12】不能用 tools/yt-dlp.exe —— 那个 PyInstaller 单文件版在本机起不来
  // （"Could not create temporary directory!"，解包失败），自检里报「yt-dlp 版本 2026.10.21」
  // 走的其实是 `python -m yt_dlp`（和唱歌链路同一个 GSV venv）。这里保持一致。
  const bin = py;
  const prefix = ['-m', 'yt_dlp'];
  fs.mkdirSync(outDir, { recursive: true });

  // ① 探元数据（--dump-single-json 不下载正文）
  const probe = await run(bin, [...prefix,
    '--no-playlist', '--no-warnings', '--skip-download',
    '--dump-single-json',
    '--referer', referer,
    '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    url
  ], { timeoutMs: 60000 });
  if (!probe.ok) {
    return { ok: false, stage: 'probe', error: pickBiliError(probe.err, '探元数据失败') };
  }
  let meta = null;
  try {
    const line = probe.out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
    meta = line ? JSON.parse(line) : null;
  } catch { meta = null; }
  if (!meta) return { ok: false, stage: 'probe', error: '拿不到视频元数据（可能是番剧/付费/地区限制）' };

  const durationSec = Math.round(Number(meta.duration) || 0);
  const title = String(meta.title || '').slice(0, 120);
  // UP 主：给她做补充说明用（主人 2026-11-12 要求「说明标题、up主、时长」）
  const uploader = String(meta.uploader || meta.channel || meta.creator || '').trim().slice(0, 40);
  if (durationSec > BILI_LIMITS.maxDurationSec) {
    return { ok: false, stage: 'limit', title, durationSec, error: '视频 ' + Math.floor(durationSec / 60) + ' 分 ' + (durationSec % 60) + ' 秒，超过 ' + (BILI_LIMITS.maxDurationSec / 60) + ' 分钟上限' };
  }
  const approxBytes = Number(meta.filesize || meta.filesize_approx || 0);
  if (approxBytes > BILI_LIMITS.maxBytes) {
    return { ok: false, stage: 'limit', title, durationSec, bytes: approxBytes, error: '预估 ' + (approxBytes / 1048576).toFixed(0) + 'MB，超过 ' + (BILI_LIMITS.maxBytes / 1048576).toFixed(0) + 'MB 上限' };
  }

  // ② 真下载：mp4 合并，1080p 封顶（再高对 QQ 没意义，还慢）
  const id = biliVideoId(url) || 'v' + Date.now();
  // 【2026-11-12 修·并发撞名】原来文件名只有 BV 号，同一个视频被两个会话同时要时，
  // 两个 yt-dlp 会往同一个目标写，后到的那个报 "ERROR: Unable to rename file"
  // （实测 09:47：我手动测的同一条链接和桥接自动下载撞在一起）。
  // 加一个短随机后缀，每次下载各自独立，谁也不踩谁。
  const uniq = Math.random().toString(36).slice(2, 8);
  const tpl = path.join(outDir, id.replace(/[^0-9A-Za-z_]/g, '_') + '.' + uniq + '.%(ext)s');

  // 【2026-11-24 修·PCDN 直链】B 站把直链下发到 *.edge.mountaintoys.cn:4483 时，
  // 本机（FlClash TUN + fake-ip）与任何代理出口都握不上手，yt-dlp 只会白跑 10 次重试。
  // 先看元数据里的 CDN 域，命中就直接走站点下载代理；否则照常 yt-dlp，失败也回落代理。
  const pcdn = deadPcdnHost(meta);
  let dl = { ok: false, out: '', err: '' };
  let ytErr = '';
  if (pcdn) {
    ytErr = '直链落在 PCDN 边缘域 ' + pcdn + '（本机不可达）';
    say('[bili] ' + ytErr + '，跳过 yt-dlp 改用站点下载代理');
  } else {
    dl = await run(bin, [...prefix,
      '--no-playlist', '--no-warnings', '--no-progress',
      '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b',
      '--merge-output-format', 'mp4',
      '--referer', referer,
      '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      '-o', tpl,
      url
    ], { timeoutMs: BILI_LIMITS.timeoutMs });
    if (!dl.ok) {
      ytErr = pickBiliError(dl.err, '下载失败');
      say('[bili] yt-dlp 下载失败（' + ytErr + '），改用站点下载代理');
    }
  }

  if (!dl.ok) {
    const srcUrl = String(meta.webpage_url || meta.original_url || url);
    const fb = await downloadViaDyx(siteDownloadUrl(srcUrl, 'video'), {
      dir: outDir,
      maxBytes: BILI_LIMITS.maxBytes,
      downloadMs: BILI_LIMITS.timeoutMs
    });
    if (fb.ok) {
      say('[bili] 站点下载代理成功 ' + ((fb.bytes || 0) / 1048576).toFixed(2) + 'MB（via=dyx）');
      return { ok: true, file: fb.file, title, uploader, durationSec, bytes: fb.bytes, via: 'dyx', sourceUrl: srcUrl };
    }
    const fbErr = String(fb.error || '未知').slice(0, 120);
    say('[bili] 站点下载代理也失败：' + fbErr);
    return { ok: false, stage: 'download', title, durationSec, error: (ytErr + '｜兜底失败：' + fbErr).slice(0, 220) };
  }
  // 找落盘文件（模板里的 %(ext)s 会变成 .mp4 / .mkv）
  const base = path.basename(tpl).replace('.%(ext)s', '');
  const found = fs.readdirSync(outDir).filter((f) => f.startsWith(base) && /\.(mp4|mkv|flv|webm)$/i.test(f));
  if (!found.length) return { ok: false, stage: 'download', title, durationSec, error: '下载命令成功但找不到输出文件' };
  const file = path.join(outDir, found.sort((a, b) => fs.statSync(path.join(outDir, b)).size - fs.statSync(path.join(outDir, a)).size)[0]);
  const bytes = fs.statSync(file).size;
  if (bytes > BILI_LIMITS.maxBytes) {
    try { fs.unlinkSync(file); } catch {}
    return { ok: false, stage: 'limit', title, durationSec, bytes, error: '实际 ' + (bytes / 1048576).toFixed(0) + 'MB，超过上限，已删' };
  }
  return { ok: true, file, title, uploader, durationSec, bytes, sourceUrl: meta.webpage_url || meta.original_url || url };
}

/** 清理 N 天前的落盘视频（每会话定期调，不阻塞）。 */
export function cleanupBiliCache(dir, keepDays = BILI_LIMITS.keepDays) {
  const d = String(dir || '').trim();
  if (!d || !fs.existsSync(d)) return 0;
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs < cutoff) { fs.unlinkSync(p); removed++; }
    } catch {}
  }
  return removed;
}

// 视频抽帧：把 QQ 里的视频抽成 N 帧拼图，交给视觉模型「看画面」。
//
// 为什么不用 media-normalize.js：那边只处理单张图片/动图，且 ffmpeg 调用故意吞掉
// stderr；视频需要先探时长（决定抽帧 fps），所以要自己跑一遍带 stderr 的 ffmpeg。
//
// 产物：一张 jpeg 网格图（默认 3×3，9 帧，行优先 左上→右下），外加一句说明。
// 依赖：ffmpeg（路径与媒体链路共用 socialV2.voice.ffmpegPath / FFMPEG_PATH / PATH）。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { runBounded, transcodeBudget, terminateAndWait } from './resource-budget.js'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveFfmpeg } from './voice-core.js'
import { safeTempDir } from './media-fetch.js'

export const VIDEO_DEFAULTS = {
  enabled: true,
  maxBytes: 12 * 1024 * 1024, // 视频文件上限（下载前拦截）
  maxSeconds: 90, // 只抽前 90 秒，长视频也能看
  frames: 9, // 拼图总帧数
  cols: 3,
  rows: 3,
  tileWidth: 320, // 每格宽度（像素）
  timeoutMs: 25000, // 单次 ffmpeg 调用上限
}

// 默认临时区：**不用系统 Temp**。实测这台机器上 TMP / C:\Windows\Temp 都被安全策略挡着
// （ffmpeg 写输出直接 Permission denied，退出码 4294967283 = -13），抽帧整条退化成
// 「看不到画面」，而且失败是静默的（调用方只看到一句「视频下载失败 / 抽帧失败」）。
// 与 media-normalize.js 用同一个 state/media-tmp，可用 QQB_MEDIA_TMP 或 opts.tmpDir 覆盖。
const FRAME_TMP_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'media-tmp');
const FRAME_TMP_FALLBACK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'agents');

/** 临时区候选（按可靠性排序）：显式 tmpDir → QQB_MEDIA_TMP → state/media-tmp → state/agents → 系统 Temp。 */
export function frameTempBases(opts = {}) {
  const bases = [];
  const push = (value) => {
    const s = String(value ?? '').trim();
    if (s && !bases.includes(s)) bases.push(s);
  };
  push(opts.tmpDir);
  push(process.env.QQB_MEDIA_TMP);
  push(FRAME_TMP_DEFAULT);
  push(FRAME_TMP_FALLBACK);
  try { push(safeTempDir()); } catch {}
  return bases;
}

/** 跑一次 ffmpeg，返回 { ok, code, stderr, error }（stderr 用来探时长）。 */
function runFfmpegCapture(...args) {
  return runBounded(transcodeBudget, () => capture(...args))
}

function capture(ffmpeg, args, timeoutMs = VIDEO_DEFAULTS.timeoutMs, tmpDir = null) {
  return new Promise((resolve) => {
    let child
    try {
      // ffmpeg 自己也会往 TMP 写中间文件；把它指到验过可写的工作目录，
      // 否则退出码会变成 4294967283（-13，等价 EACCES），stderr 里还看不出原因。
      const options = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      if (tmpDir) options.env = { ...process.env, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir }
      child = spawn(ffmpeg, args, options)
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}` })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    let timedOut = false
    let timer = setTimeout(() => {
      timedOut = true
      timer = terminateAndWait(child, () => finish({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`, stderr }));
    }, timeoutMs)
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    child.on('error', (error) => !timedOut && finish({
      ok: false,
      error: error?.code === 'ENOENT' ? '找不到 ffmpeg（设置 config.json 的 socialV2.voice.ffmpegPath）' : `ffmpeg 不可用：${error?.message ?? error}`,
      stderr,
    }))
    child.on('close', (code) => finish(timedOut ? { ok: false, error: 'ffmpeg 超时', stderr } : { ok: code === 0, code, stdout, stderr }))
  })
}

/** 从 ffmpeg stderr 里解析 `Duration: HH:MM:SS.xx`。解析不到返回 null。 */
export function parseDurationSeconds(stderr) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr ?? ''))
  if (!m) return null
  const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return Number.isFinite(secs) && secs > 0 ? secs : null
}

/**
 * 判断一个 OneBot 媒体段到底是不是视频。
 *
 * 为什么要这个函数：QQ 的「短视频 / 表情小视频」在网关上**不一定是 `video` 段**，
 * 实测（multimedia.nt.qq.com.cn，appid=1415, orgfmt=t264）发过来的是
 * `{type:'image', data:{file:'11a4….mp4', url:'…&format=origin&orgfmt=t264&…'}}`
 * —— 段类型是 image、文件却是 mp4。只按段类型判，视频就会被当成图片塞给
 * acceptImageBuffer，最后模型只看到一句「获取失败」，永远看不到画面。
 *
 * 判定只看两处证据：文件扩展名、URL 里的视频指纹（orgfmt=t264/h265、.mp4 等）。
 * 普通图片（.jpg/.png/.gif/.webp、appid=1407 的 fileid 链接）不会被误判。
 */
export function looksLikeVideo(file, url) {
  const f = String(file ?? '').trim().toLowerCase();
  if (/\.(mp4|m4v|mov|webm|mkv|3gp|avi|flv|ts)$/.test(f)) return true;
  const u = String(url ?? '').trim().toLowerCase();
  if (!u) return false;
  if (/\.(mp4|m4v|mov|webm|mkv|3gp|avi)(\?|#|$)/.test(u)) return true;
  // QQ 多媒体 CDN 的视频指纹：format=origin 且带 orgfmt=t264 / h265 / hevc
  if (/orgfmt=(t264|h264|h265|hevc|av1|t265)/.test(u)) return true;
  return false;
}

function pickVideoExt(mimeType, file = '') {
  const byMime = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'video/3gpp': '.3gp',
  }
  if (byMime[String(mimeType ?? '').toLowerCase()]) return byMime[String(mimeType).toLowerCase()]
  const ext = path.extname(String(file ?? '')).toLowerCase()
  return /^\.(mp4|mov|webm|mkv|3gp|avi)$/.test(ext) ? ext : '.mp4'
}

/** 在一个已建好的工作目录里跑「探时长 + 抽帧拼图」；失败只返回原因，不抛。 */
async function extractGridInWorkspace(dir, source, o, ffmpeg) {
  const inFile = typeof source === 'string' ? source : path.join(dir, 'in' + pickVideoExt(o.mimeType, o.file))
  const outFile = path.join(dir, 'grid.jpg')
  if (typeof source !== 'string') await fs.promises.writeFile(inFile, source)

  // 时长未知时仍可抽帧，但回执不把估算当作媒体时长。
  const probe = await runFfmpegCapture(ffmpeg, ['-hide_banner', '-i', inFile], Math.min(o.timeoutMs, 12000), dir)
  const duration = parseDurationSeconds(probe.stderr)
  const configuredSeconds = Number(o.maxSeconds)
  const maxSeconds = Number.isFinite(configuredSeconds) && configuredSeconds > 0 ? configuredSeconds : VIDEO_DEFAULTS.maxSeconds
  const watched = Math.min(duration ?? 10, maxSeconds)
  const requested = Math.max(4, Math.min(12, Math.round(Number(o.frames) || VIDEO_DEFAULTS.frames)))
  const sourceFps = Number(/Video:[^\r\n]*?\b(\d+(?:\.\d+)?) fps\b/.exec(probe.stderr)?.[1]) || 0
  const frameCount = sourceFps ? Math.min(requested, Math.max(1, Math.floor(watched * sourceFps + 1e-6))) : requested
  const colPreference = Math.max(1, Math.min(12, Math.round(Number(o.cols) || VIDEO_DEFAULTS.cols)))
  const rowPreference = Math.max(1, Math.min(12, Math.round(Number(o.rows) || VIDEO_DEFAULTS.rows)))
  let cols = colPreference * rowPreference === frameCount ? colPreference : Math.min(colPreference, Math.ceil(Math.sqrt(frameCount)))
  let rows = Math.ceil(frameCount / cols)
  const scale = Math.max(96, Math.round(Number(o.tileWidth) || 320))
  const window = `setpts=PTS-STARTPTS,trim=duration=${watched}`
  const fps = frameCount / watched
  const filter = `${window},fps=${fps}:round=up,scale=${scale}:-2,showinfo,tile=${cols}x${rows}:nb_frames=${frameCount}:padding=4`
  const render = (filters) => runFfmpegCapture(ffmpeg,
    ['-hide_banner', '-nostats', '-y', '-i', inFile, '-vf', filters, '-frames:v', '1', '-q:v', '3', outFile], o.timeoutMs, dir)
  let res = await render(filter)
  let actualFrames = Math.min(frameCount, [...String(res.stderr || '').matchAll(/showinfo[^\]\n]*\]\s+n:\s*\d+/g)].length)

  // 极短或缺少可靠时长的输入，采样率可能取不到帧。回退首帧仍遵守同一个时间窗口。
  const usable = () => {
    try { const s = fs.statSync(outFile); return s.isFile() && s.size > 0 } catch { return false }
  }
  if (!res.ok || !usable() || !actualFrames) {
    try { fs.unlinkSync(outFile) } catch {}
    res = await render(`${window},scale=${scale}:-2`)
    actualFrames = 1
    cols = rows = 1
  }
  if (!res.ok || !usable()) {
    return { ok: false, error: `抽帧失败：${String(res.error || res.stderr || '').split('\n').slice(-3).join(' ').slice(-200)}`, duration }
  }
  const bytes = await fs.promises.readFile(outFile)
  return {
    ok: true,
    buffer: bytes,
    mimeType: 'image/jpeg',
    duration,
    frames: actualFrames,
    note: `${duration === null ? '时长未知' : `视频 ${duration.toFixed(1)}s`}${duration === null || duration > maxSeconds ? `（只抽前 ${maxSeconds}s）` : ''}，抽 ${actualFrames} 帧${actualFrames > 1 ? `拼成 ${cols}×${rows} 网格，行优先 左上→右下` : ''}`
  }
}

/**
 * 把视频字节抽帧拼成一张图。
 * @param {Buffer} buffer 视频原始字节
 * @param {object} [opts] 覆盖 VIDEO_DEFAULTS；ffmpegPath 同媒体链路
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string, duration?:number}>}
 */
export async function videoToFrameGrid(buffer, opts = {}) {
  const o = { ...VIDEO_DEFAULTS, ...opts }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, error: '视频字节为空' }
  if (!o.enabled) return { ok: false, error: '视频抽帧已关闭（socialV2.media.videoEnabled=false）' }
  if (buffer.length > o.maxBytes) {
    return { ok: false, error: `视频超过上限 ${Math.round(o.maxBytes / 1048576)}MB（${Math.round(buffer.length / 1048576)}MB）` }
  }
  return gridFromSource(buffer, o)
}

// Only paths created in this private directory can bypass buffer staging.
export async function stageRemoteVideo(url, opts, download) {
  const o = { ...VIDEO_DEFAULTS, ...opts }
  let dir, failure
  for (const base of frameTempBases(o)) {
    try {
      await fs.promises.mkdir(base, { recursive: true })
      dir = await fs.promises.mkdtemp(path.resolve(base, 'qqb-stream-'))
      break
    } catch (error) { failure = error }
  }
  if (!dir) throw failure ?? Error('没有可用的临时目录')
  const file = path.join(dir, 'input.mp4')
  const cleanup = () => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 2 })
  try {
    const result = await download(url, file, o.maxBytes, { minBytes: 1 })
    const stat = await fs.promises.stat(file)
    if (!stat.isFile() || !stat.size || stat.size !== result.bytes || stat.size > o.maxBytes) {
      throw Error('视频大小不符或超限')
    }
    return { bytes: stat.size, cleanup, grid: () => gridFromSource(file, o) }
  } catch (error) {
    await cleanup()
    throw error
  }
}

// Local inputs have already passed the bridge's realpath allowlist. Keep
// a single source descriptor open, never hand the original path to FFmpeg.
export function stageLocalVideo(file, opts) {
  return stageRemoteVideo(file, opts, async (source, target, max) => {
    const input = await fs.promises.open(source, 'r')
    try {
      const before = await input.stat()
      if (!before.isFile() || !before.size || !(before.size <= max)) throw Error('视频大小不符或超限')
      const output = await fs.promises.open(target, 'wx', 0o600)
      try {
        const chunk = Buffer.allocUnsafe(Math.min(before.size, 256 * 1024))
        let bytes = 0
        while (bytes < before.size) {
          const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, before.size - bytes), bytes)
          if (!bytesRead) throw Error('视频文件被截断')
          await output.writeFile(chunk.subarray(0, bytesRead))
          bytes += bytesRead
        }
        const after = await input.stat()
        if (after.size !== bytes || after.mtimeMs !== before.mtimeMs) throw Error('视频读取期间发生变更')
        return { bytes }
      } finally { await output.close() }
    } finally { await input.close() }
  })
}

export function stageBase64Video(encoded, opts) {
  return stageRemoteVideo(encoded, opts, async (source, target, max) => {
    if (typeof source !== 'string' || !source.length || source.length > Math.ceil(max / 3) * 4 ||
        source.length % 4 === 1 || /[^a-zA-Z0-9+/_=-]/.test(source) ||
        (source.includes('=') && (source.length % 4 || !/^={1,2}$/.test(source.slice(source.indexOf('=')))))) {
      throw Error('视频 Base64 不合法或超限')
    }
    const output = await fs.promises.open(target, 'wx', 0o600)
    let bytes = 0
    try {
      const stride = 256 * 1024 // aligned to complete base64 groups
      for (let offset = 0; offset < source.length; offset += stride) {
        const chunk = Buffer.from(source.slice(offset, offset + stride), 'base64')
        bytes += chunk.length
        if (bytes > max) throw Error('视频大小超限')
        await output.writeFile(chunk)
      }
      return { bytes }
    } finally { await output.close() }
  })
}

async function gridFromSource(buffer, o) {
  if (!o.enabled) return { ok: false, error: '视频抽帧已关闭' }
  const ffmpeg = resolveFfmpeg({ ffmpegPath: o.ffmpegPath ?? null })
  // 2026-10-31 修：原来裸用 os.tmpdir() + mkdtempSync，本机 TMP 一旦不可写就直接抛异常，
  // 整条抽帧请求变成 500（外观上和「视频看不到」一模一样）。
  // 2026-12-10 修：只挑一个目录仍然不够 —— safeTempDir() 的最后兜底就是 os.tmpdir()，
  // 系统 Temp 被 ACL / 杀软卡住时它照样返回坏目录，于是每条群视频都静默失败。
  // 现在按可靠性排序列出候选、逐个真建目录；某个目录上 ffmpeg 跑不通就换下一个重来。
  const failures = []
  let lastError = ''
  let duration = null
  for (const base of frameTempBases(o)) {
    let dir = null
    try {
      await fs.promises.mkdir(base, { recursive: true })
      dir = await fs.promises.mkdtemp(path.join(base, 'qqb-video-'))
    } catch (error) {
      failures.push(`建不出来临时目录 ${base}：${String(error?.code || error?.message || error).trim()}`)
      continue
    }
    try {
      const result = await extractGridInWorkspace(dir, buffer, o, ffmpeg)
      if (result.ok) return result
      lastError = result.error
      if (Number.isFinite(result.duration)) duration = result.duration
    } catch (error) {
      lastError = `抽帧异常：${error?.message ?? error}`
    } finally {
      try { await fs.promises.rm(dir, { recursive: true, force: true }) } catch {}
    }
  }
  if (!lastError && failures.length) return { ok: false, error: failures.join('；'), duration }
  return { ok: false, error: lastError || '抽帧失败（没有可用的临时目录）', duration }
}

// Caller supplies an already resolved and approved local media path.
// Read exactly the validated length even if the file grows while being read.
export async function readLocalVideo(file, maxBytes) {
  const handle = await fs.promises.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size || !(stat.size <= maxBytes)) return null
    const buffer = Buffer.allocUnsafe(stat.size)
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    return (await handle.stat()).size === stat.size ? buffer : null
  } finally {
    await handle.close()
  }
}

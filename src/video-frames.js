// 视频抽帧：把 QQ 里的视频抽成 N 帧拼图，交给视觉模型「看画面」。
//
// 为什么不用 media-normalize.js：那边只处理单张图片/动图，且 ffmpeg 调用故意吞掉
// stderr；视频需要先探时长（决定抽帧 fps），所以要自己跑一遍带 stderr 的 ffmpeg。
//
// 产物：一张 jpeg 网格图（默认 3×3，9 帧，行优先 左上→右下），外加一句说明。
// 依赖：ffmpeg（路径与媒体链路共用 socialV2.voice.ffmpegPath / FFMPEG_PATH / PATH）。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

/** 跑一次 ffmpeg，返回 { ok, code, stderr, error }（stderr 用来探时长）。 */
function runFfmpegCapture(ffmpeg, args, timeoutMs = VIDEO_DEFAULTS.timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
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
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`, stderr })
    }, timeoutMs)
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    child.on('error', (error) => finish({
      ok: false,
      error: error?.code === 'ENOENT' ? '找不到 ffmpeg（设置 config.json 的 socialV2.voice.ffmpegPath）' : `ffmpeg 不可用：${error?.message ?? error}`,
      stderr,
    }))
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }))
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
  const ffmpeg = resolveFfmpeg({ ffmpegPath: o.ffmpegPath ?? null })
  // 2026-10-31 修：原来裸用 os.tmpdir() + mkdtempSync，本机 TMP 一旦不可写就直接抛异常，
  // 整条抽帧请求变成 500（外观上和「视频看不到」一模一样）。改成挑一个验过能写的目录，
  // 并且真取不到工作目录时返回结构化错误，让调用方还能拿到原因。
  let dir
  try {
    dir = fs.mkdtempSync(path.join(safeTempDir(), 'qqb-video-'))
  } catch (error) {
    return { ok: false, error: `建不出来临时目录：${error?.code || ''} ${error?.message || error}`.trim() }
  }
  const inFile = path.join(dir, 'in' + pickVideoExt(o.mimeType, o.file))
  const outFile = path.join(dir, 'grid.jpg')
  try {
    fs.writeFileSync(inFile, buffer)

    // 1) 探时长（拿不到就当 10 秒，抽帧仍能跑）
    const probe = await runFfmpegCapture(ffmpeg, ['-hide_banner', '-i', inFile], Math.min(o.timeoutMs, 12000))
    let duration = parseDurationSeconds(probe.stderr)
    if (!duration) duration = 10
    const watched = Math.max(0.4, Math.min(duration, o.maxSeconds))

    // 2) 抽帧拼图：fps 取「总帧数 / 观看时长」，保证刚好凑满一格网格
    const frames = Math.max(4, Math.min(12, Math.round(Number(o.frames) || 9)))
    const cols = Math.max(1, Math.round(Number(o.cols) || 3))
    const rows = Math.max(1, Math.round(Number(o.rows) || Math.ceil(frames / cols)))
    const total = cols * rows
    const fps = Math.min(10, Math.max(0.05, total / watched))
    const scale = Math.max(96, Math.round(Number(o.tileWidth) || 320))
    const filter = `fps=${fps.toFixed(4)},scale=${scale}:-2,tile=${cols}x${rows}:padding=4:margin=0`
    let res = await runFfmpegCapture(ffmpeg, ['-y', '-i', inFile, '-vf', filter, '-frames:v', '1', '-q:v', '3', outFile], o.timeoutMs)

    // 3) 兜底：极短视频可能凑不满 9 格 → 退成 2×2
    if (!res.ok || !fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
      const fps2 = Math.min(10, Math.max(0.05, 4 / watched))
      res = await runFfmpegCapture(ffmpeg, ['-y', '-i', inFile, '-vf', `fps=${fps2.toFixed(4)},scale=${scale}:-2,tile=2x2:padding=4`, '-frames:v', '1', '-q:v', '3', outFile], o.timeoutMs)
    }
    if (!res.ok || !fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
      return { ok: false, error: `抽帧失败：${String(res.error || res.stderr || '').split('\n').slice(-3).join(' ').slice(-200)}`, duration }
    }
    const bytes = fs.readFileSync(outFile)
    return {
      ok: true,
      buffer: bytes,
      mimeType: 'image/jpeg',
      duration,
      frames: total,
      note: `视频 ${watched.toFixed(1)}s${duration > o.maxSeconds ? `（只抽前 ${o.maxSeconds}s）` : ''}，抽 ${total} 帧拼成 ${cols}×${rows} 网格，行优先 左上→右下`,
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

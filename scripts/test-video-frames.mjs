// 视频「看一眼」链路自测：识别 + 下载 + ffmpeg 抽帧拼图。
//
// 跑法：node scripts/test-video-frames.mjs [视频URL或本地路径]
// 不给参数时，自动从 state/social-v2.json 里挑最新一条真实 QQ 视频（需要 rkey 没过期）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { looksLikeVideo, videoToFrameGrid, frameTempBases } from '../src/video-frames.js'
import { safeFetchRawBuffer } from '../src/safe-fetch.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FFMPEG = process.env.FFMPEG_PATH || 'E:/qq-bridge/tools/ffmpeg/ffmpeg.exe'
const OUT = path.join(ROOT, 'state', 'test-video-grid.jpg')

let failed = 0
function check(name, got, want) {
  const ok = got === want
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  期望=${want} 实际=${got}`)
}

// ── 1) 识别：真实 QQ 视频会伪装成 image 段（file=*.mp4 / orgfmt=t264）──
const cases = [
  ['mp4 文件名的 image 段（真实案例）', { file: 'f7c40b06f88c116413c46fca8d765b27.mp4', url: 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&orgfmt=t264&spec=0&rkey=x' }, true],
  ['h265 视频 URL', { file: '', url: 'https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&orgfmt=t265&rkey=x' }, true],
  ['普通 jpg 图片', { file: 'CB92EA06F48BE976E4D144EB00E5963F.jpg', url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=x&rkey=y' }, false],
  ['gif 动图', { file: 'abc.gif', url: 'https://gchat.qpic.cn/gchatpic_new/x/0-0-ABC/0?term=2' }, false],
  ['市场表情 mface', { file: '', url: 'https://i.pximg.net/common/emoticon/x.png' }, false],
  ['video 段无扩展名 + get_file 引用', { file: 'A1B2C3D4', url: '' }, false]
]
for (const [name, arg, want] of cases) check(name, looksLikeVideo(arg.file, arg.url), want)

// ── 2) 取一段真实视频字节 ──
let buffer = null
const arg = process.argv[2] || ''
if (arg && fs.existsSync(arg)) {
  buffer = fs.readFileSync(arg)
  console.log(`输入：本地文件 ${arg}（${(buffer.length / 1048576).toFixed(2)}MB）`)
} else if (/^https?:\/\//i.test(arg)) {
  buffer = (await safeFetchRawBuffer(arg, 20 * 1024 * 1024)).buffer
  console.log(`输入：URL，下载 ${(buffer.length / 1048576).toFixed(2)}MB`)
} else {
  // 自动挑最新一条真实 QQ 视频
  const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'social-v2.json'), 'utf8'))
  const found = []
  const walk = (o) => {
    if (!o || typeof o !== 'object') return
    if (Array.isArray(o)) { for (const v of o) walk(v); return }
    if (Array.isArray(o.media)) {
      for (const m of o.media) {
        if (m && m.url && looksLikeVideo(m.file, m.url)) found.push({ url: m.url, time: Number(o.time) || 0 })
      }
    }
    for (const k of Object.keys(o)) if (k !== 'media') walk(o[k])
  }
  walk(state)
  found.sort((a, b) => b.time - a.time)
  if (!found.length) {
    console.log('SKIP  没有可用的真实视频 URL；用 ffmpeg 生成一段测试视频再跑')
  } else {
    const pick = found[0]
    const ageMin = Math.round((Date.now() - pick.time) / 60000)
    console.log(`输入：state 里最新视频（${ageMin} 分钟前，rkey 可能已过期）`)
    try {
      buffer = (await safeFetchRawBuffer(pick.url, 20 * 1024 * 1024)).buffer
      console.log(`下载成功 ${(buffer.length / 1048576).toFixed(2)}MB`)
    } catch (error) {
      console.log(`SKIP  真实视频下载失败（多半是 rkey 过期）：${error.message}`)
    }
  }
}

// ── 3) 抽帧拼图 ──
if (!buffer || buffer.length === 0) {
  console.log('没有视频字节，跳过抽帧测试（换成本地文件：node scripts/test-video-frames.mjs E:/tmp/a.mp4）')
} else {
  const t0 = Date.now()
  const grid = await videoToFrameGrid(buffer, { ffmpegPath: FFMPEG, mimeType: 'video/mp4' })
  const ms = Date.now() - t0
  if (!grid.ok) {
    failed += 1
    console.log(`FAIL  抽帧失败：${grid.error}`)
  } else {
    fs.writeFileSync(OUT, grid.buffer)
    console.log(`PASS  抽帧 ${ms}ms，产物 ${(grid.buffer.length / 1024).toFixed(0)}KB → ${OUT}`)
    console.log(`      说明：${grid.note}`)
    check('产物是 JPEG', grid.buffer[0] === 0xff && grid.buffer[1] === 0xd8, true)
  }
}

// ── 4) 临时目录候选（2026-12-10 修：系统 Temp 被 ACL/杀软卡住时抽帧会整条静默失败）──
const bases = frameTempBases()
check('抽帧临时目录首选仓库内', !!bases[0] && bases[0].startsWith(ROOT), true)
check('系统 Temp 不排在第一位', /AppData[\\/]Local[\\/]Temp$/i.test(String(bases[0] || '')), false)

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)

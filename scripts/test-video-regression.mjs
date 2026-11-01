// 回归自测：同一批真实消息里，视频走抽帧、普通图片仍是图片（不能因为加了视频支持把图片搞坏）。
import fs from 'node:fs'

const ROOT = 'E:/qq-bridge'
const ct = fs.readFileSync(`${ROOT}/state/console-token`, 'utf8').trim()
const key = 'group:780075412'
const token = 'ab26591a7cc362e34007c0ab38d934985337690f11c8a4f9'
const st = JSON.parse(fs.readFileSync(`${ROOT}/state/social-v2.json`, 'utf8')).conversations[key]
const all = st.recentMessages || []

const isVid = (m) => Array.isArray(m.media) && m.media.some((x) => /\.mp4$/i.test(x.file || '') || /orgfmt=t26/i.test(x.url || ''))
const isImg = (m) => {
  if (!Array.isArray(m.media) || m.media.length === 0) return false
  return m.media.every((x) => x.kind === 'image' && /\.(jpg|jpeg|png|gif|webp)$/i.test(x.file || ''))
}

const samples = [
  ['视频', all.filter(isVid).slice(-1)[0]],
  ['图片', all.filter(isImg).slice(-1)[0]]
]

let failed = 0
for (const [label, m] of samples) {
  if (!m) { console.log(`${label}：没有样本`); continue }
  const q = new URLSearchParams({ key, messageId: String(m.messageId), token: ct })
  const j = await (await fetch(`http://127.0.0.1:3100/api/images/message?${q}`, { headers: { 'x-agent-token': token } })).json()
  const got = (j.images || []).map((i) => `${i.kind}/${i.mimeType}/${(i.data || '').length}B/${i.text || ''}`)
  const ok = j.ok === true && (j.images || []).length > 0 && (j.images || []).every((i) => i.data && i.mimeType)
  const wantKind = label === '视频' ? 'video' : 'image'
  const kindOk = (j.images || []).every((i) => i.kind === wantKind)
  if (!ok || !kindOk) failed += 1
  console.log(`${ok && kindOk ? 'PASS' : 'FAIL'}  ${label} msg=${m.messageId} text=${m.text?.slice(0, 12)} -> ${got.join(' | ')}`)
}

console.log(failed === 0 ? '\nALL PASS（视频=抽帧拼图，图片=原图）' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)

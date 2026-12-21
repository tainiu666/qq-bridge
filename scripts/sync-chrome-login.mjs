#!/usr/bin/env node
// sync-chrome-login.mjs — 把日常 Chrome 的登录态同步进 qq_browse 的独立 profile
//
// 背景：qq_browse 走 headless + 独立 user-data-dir（state/wb-profile-<站>），
// 不会读你日常 Chrome 的登录态，也不能直接共用（同一目录双开会被 Chrome 锁死）。
// 所以用「复制」的办法：把日常 Chrome 的 Cookies + Local State + Preferences
// 拷进各站的独立 profile，headless 打开就是登录态。
//
// 2026-11-11 实测：Chrome 的 Cookies 在运行期间是独占锁（连共享读都 EBUSY），
// 所以必须先结束 Chrome 进程再拷。拷完你重开 Chrome 即可，标签页会自己恢复。
//
// 用法：
//   node scripts/sync-chrome-login.mjs                 # 交互：检测到 Chrome 就提示你先关
//   node scripts/sync-chrome-login.mjs --kill          # 直接结束 Chrome（标签会恢复）
//   node scripts/sync-chrome-login.mjs --sites=douyin,xiaohongshu
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE = path.join(ROOT, 'state')
const CHROME_UD = process.env.QQB_CHROME_UD
  || path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')
  || 'C:/Users/TaiNiu/AppData/Local/Google/Chrome/User Data'

const args = process.argv.slice(2)
const kill = args.includes('--kill')
const siteArg = args.find((a) => a.startsWith('--sites='))
const SITES = siteArg
  ? siteArg.slice('--sites='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : ['douyin', 'xiaohongshu', 'weibo', 'zhihu', 'bilibili', 'BaiduTieba']

const JOBS = [
  ['Default/Network/Cookies', 'Default/Network/Cookies'],
  ['Local State', 'Local State'],
  ['Default/Preferences', 'Default/Preferences']
]

function chromeCount() {
  try {
    const out = execFileSync('pwsh', ['-NoProfile', '-Command',
      '(Get-Process -Name chrome -ErrorAction SilentlyContinue | Measure-Object).Count'], { windowsHide: true, encoding: 'utf8' })
    return Number(String(out).trim()) || 0
  } catch { return 0 }
}

function killChrome() {
  try {
    spawnSync('pwsh', ['-NoProfile', '-Command',
      'Get-Process -Name chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue'], { windowsHide: true, encoding: 'utf8' })
  } catch {}
}

const before = chromeCount()
console.log('日常 Chrome 进程数: ' + before)
if (before > 0) {
  if (!kill) {
    console.log('\nChrome 还在跑，Cookies 被独占锁、拷不出来。')
    console.log('请先彻底退出 Chrome（关窗口不够，托盘/后台也要退），然后重跑本脚本；')
    console.log('或者加 --kill 让我直接结束它（重开后标签页会自动恢复）。')
    process.exit(2)
  }
  console.log('按 --kill 结束 Chrome…')
  killChrome()
  for (let i = 0; i < 20; i++) {
    if (chromeCount() === 0) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800)
  }
  console.log('剩余 Chrome 进程: ' + chromeCount())
}

if (!fs.existsSync(CHROME_UD)) {
  console.log('找不到日常 Chrome 的 User Data：' + CHROME_UD)
  process.exit(1)
}

let okSites = 0
for (const site of SITES) {
  const dst = path.join(STATE, 'wb-profile-' + site)
  let ok = 0
  const errs = []
  for (const [from, to] of JOBS) {
    const s = path.join(CHROME_UD, from)
    const d = path.join(dst, to)
    try {
      if (!fs.existsSync(s)) throw Object.assign(new Error('源不存在'), { code: 'ENOENT' })
      fs.mkdirSync(path.dirname(d), { recursive: true })
      fs.cpSync(s, d, { force: true })
      ok++
    } catch (e) { errs.push(from + ':' + (e.code || e.message)) }
  }
  const ck = path.join(dst, 'Default/Network/Cookies')
  const kb = fs.existsSync(ck) ? (fs.statSync(ck).size / 1024).toFixed(0) + 'KB' : '无'
  console.log((ok === JOBS.length ? '✓ ' : '! ') + site + '  ' + ok + '/' + JOBS.length + ' 项，Cookies ' + kb + (errs.length ? '  [' + errs.join('; ') + ']' : ''))
  if (ok > 0) okSites++
}

console.log('\n完成：' + okSites + '/' + SITES.length + ' 个站已同步。现在可以重新打开 Chrome 了。')
console.log('提示：如果你在 Chrome 里退出过登录、或换了账号，重跑本脚本即可再次同步。')

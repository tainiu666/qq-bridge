#!/usr/bin/env node
// browser-login.mjs — 给 qq_browse 的持久 profile 做一次人工登录（扫码/Cookie 同意）
//
// 为什么需要它：qq_browse 走 headless + 持久 profile（state/wb-profile-<key>）。
// 抖音/小红书这类站没登录态就只能拿到登录墙；以前靠 state/cookies/*.txt 导入，
// 但 txt 会过期、也不含 localStorage 里的 token。用真实浏览器登录一次，登录态就直接
// 写进那个 profile，之后的 headless 浏览复用同一目录，无需再维护 txt。
//
// 用法：
//   node scripts/browser-login.mjs douyin      # 打开抖音首页，扫码登录后关窗口
//   node scripts/browser-login.mjs https://www.xiaohongshu.com
//   node scripts/browser-login.mjs douyin --check   # 只看会用哪个 profile/浏览器，不启动
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findBrowser } from '../src/web-read.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE = path.join(ROOT, 'state')

// site 关键词 → { url, profileKey }。profileKey 必须与 bridge.js 的规则一致：
// profileKey = basename(cookiesFile 或 target) 去掉 .txt，所以这里直接用 cookie 文件名。
const SITES = {
  douyin: { url: 'https://www.douyin.com/discover', profileKey: 'douyin' },
  xiaohongshu: { url: 'https://www.xiaohongshu.com/explore', profileKey: 'xiaohongshu' },
  weibo: { url: 'https://weibo.com/', profileKey: 'weibo' },
  zhihu: { url: 'https://www.zhihu.com/', profileKey: 'zhihu' },
  tieba: { url: 'https://tieba.baidu.com/', profileKey: 'BaiduTieba' },
  bilibili: { url: 'https://www.bilibili.com/', profileKey: 'bilibili' },
  x: { url: 'https://x.com/', profileKey: 'X' }
}

const raw = process.argv.slice(2).filter((a) => !a.startsWith('--'))[0] || 'douyin'
const checkOnly = process.argv.includes('--check')
const site = SITES[String(raw).toLowerCase()]
const target = site ? site.url : raw
const profileKey = site ? site.profileKey : String(raw).replace(/[^\w.-]+/g, '_').slice(0, 40)
const profileDir = path.join(STATE, 'wb-profile-' + profileKey)
const browser = findBrowser()

console.log('目标页面   : ' + target)
console.log('profile 目录: ' + profileDir)
console.log('浏览器     : ' + (browser || '(没找到 Chrome/Edge)'))
if (!browser) process.exit(1)
if (checkOnly) { console.log('--check 模式，不启动。去掉 --check 即可开始登录。'); process.exit(0) }

// 先确保这个 profile 没有被桥接的 headless 占着（同目录双开会起不来）
fs.mkdirSync(profileDir, { recursive: true })
console.log('')
console.log('>>> 浏览器会打开窗口：请在里面完成扫码/登录，登录成功后直接关掉窗口。')
console.log('>>> 关闭窗口后，登录态就留在这个 profile 里，之后 headless 浏览直接复用。')
console.log('')

const child = spawn(browser, [
  '--user-data-dir=' + profileDir,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--window-size=1280,900',
  '--lang=zh-CN',
  target
], { detached: false, stdio: 'ignore', windowsHide: false })

child.on('error', (e) => { console.error('启动失败：' + (e && e.message)); process.exit(1) })
child.on('exit', () => {
  console.log('窗口已关闭，登录态已写入：' + profileDir)
  process.exit(0)
})

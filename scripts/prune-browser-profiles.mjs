#!/usr/bin/env node
// prune-browser-profiles.mjs — 只清 Chrome 缓存，保留登录态
//
// 背景：qq_browse 每个站点一个持久 profile（state/wb-profile-*），登录态就存在里面。
// 但 Chrome 会往里堆 Cache / Code Cache / Service Worker 这些可再生数据，实测 13 个
// 目录合计 1.9GB，其中登录态往往只有几百 KB。整体删目录会让下次重新登录、还会被
// 抖音/小红书当成新设备风控，所以只按白名单删缓存。
//
// 用法：
//   node scripts/prune-browser-profiles.mjs --dry   # 只统计，不删
//   node scripts/prune-browser-profiles.mjs         # 执行清理
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pruneProfileCache } from '../src/web-browse.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATE = path.join(ROOT, 'state')
const dry = process.argv.includes('--dry')

const PATTERN = /^(wb-profile-.+|web-read-profile|web-browse-profile.*|_xprofile)$/
const SKIP = new Set(['edge-profile'])

function sizeOf(p) {
  let total = 0
  const walk = (q) => {
    let st
    try { st = fs.statSync(q) } catch { return }
    if (st.isFile()) { total += st.size; return }
    let list = []
    try { list = fs.readdirSync(q) } catch { return }
    for (const n of list) walk(path.join(q, n))
  }
  walk(p)
  return total
}
const mb = (b) => (b / 1024 / 1024).toFixed(1) + 'MB'
// 与 src/web-browse.js 的 pruneProfileCache 白名单保持一致（干跑估算用）
const CACHE_SUBS = [
  'Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/DawnGraphiteCache',
  'Default/DawnWebGPUCache', 'Default/ShaderCache', 'Default/GrShaderCache', 'Default/CacheStorage',
  'Default/Service Worker', 'Default/Media Cache', 'Default/Session Storage', 'Default/File System',
  'Default/blob_storage', 'Default/load_statistics.db', 'Default/load_statistics.db-wal',
  'Default/load_statistics.db-shm', 'Default/EdgeCoupons', 'Default/optimization_guide_model_store',
  'GrShaderCache', 'GraphiteDawnCache', 'ShaderCache', 'Crashpad', 'component_crx_cache',
  'extensions_crx_cache', 'segmentation_platform', 'optimization_guide_model_store',
  'ProvenanceData', 'WidevineCdm', 'Edge Entity Extraction', 'Edge Wallet', 'Edge Shopping',
  'Subresource Filter', 'EdgeLanguageDetectionModel', 'BrowserMetrics', 'BrowserMetrics-spare.pma',
  'Edge Sidebar', 'EdgeCoupons', 'EdgeAutofill'
]

const names = fs.existsSync(STATE) ? fs.readdirSync(STATE) : []
const targets = names.filter((n) => PATTERN.test(n) && !SKIP.has(n))
let before = 0
let after = 0
const rows = []
for (const name of targets) {
  const dir = path.join(STATE, name)
  let st
  try { st = fs.statSync(dir) } catch { continue }
  if (!st.isDirectory()) continue
  const b = sizeOf(dir)
  before += b
  let freed = 0
  if (!dry) {
    const r = pruneProfileCache(dir)
    freed = r.freedBytes
    after += sizeOf(dir)
  } else {
    for (const sub of CACHE_SUBS) {
      const p = path.join(dir, ...sub.split('/'))
      try { if (fs.existsSync(p)) freed += sizeOf(p) } catch {}
    }
    after += b - freed
  }
  rows.push({ name, before: b, freed })
}
rows.sort((a, b) => b.before - a.before)
for (const r of rows) console.log('  ' + r.name.padEnd(32) + mb(r.before).padStart(9) + '  可清 ' + mb(r.freed))
console.log('')
console.log('合计 ' + rows.length + ' 个目录：' + mb(before) + (dry ? '（干跑，未删）' : ' -> ' + mb(after)) + '，可释放 ' + mb(before - after))
if (dry) console.log('去掉 --dry 即执行清理；登录态（Cookies / Local Storage / IndexedDB）不会被动。')

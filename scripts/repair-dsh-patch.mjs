#!/usr/bin/env node
// 修复 DSH 保存设置时整份重写 cordis.patch.yml 造成的条目丢失。
//
// 背景（2026-11-14）：桌面版在「设置/插件」里保存时，会按它内存里的模型整份重写
// profiles/<profile>/cordis.patch.yml，把它不认识的条目悄悄丢掉。19:54 那次就把文件
// 从 ~100KB 砍到 19930B，丢掉了 4 个 MCP insert 块和 agent-preset-registry 等条目；
// registry 一没，config.json 里 socialV2.agentPreset=qq-chat-v2 解析不到，群聊/私聊
// 两条会话同时回落默认预设 → mcp__snowluma__* 整片 unknown tool。
//
// 用法：
//   node scripts/repair-dsh-patch.mjs desktop --check    # 只体检，有缺失退出码 1
//   node scripts/repair-dsh-patch.mjs desktop --apply    # 从最近的备份补回缺失条目
//
// 安全：--apply 前先把当前文件备份成 cordis.patch.yml.bak-YYYYMMDD-HHMM；
// 只追加缺失条目，不删除、不修改任何现有条目。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const yaml = (await import('js-yaml')).default

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const argv = process.argv.slice(2)
const PROFILE = argv.find((a) => !a.startsWith('--')) || 'desktop'
const APPLY = argv.includes('--apply')
const JSON_OUT = argv.includes('--json')

const patchPath = path.join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')

/** 必须存在的托管条目。缺一条就会出现「工具整片消失」这类故障。 */
const REQUIRED = [
  'agent-preset-registry',
  'mcp-snowluma',
  'mcp-snowluma-host',
  'mcp-web-search-safe',
  'mcp-refs',
  'mnemon',
  'mnemon-strategy-auto-capture',
  'mnemon-strategy-scoped',
  'subagent',
  'subagent-model-selection-settings',
  'ui-settings-general',
  'web-ui-market'
]

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes())
}

function loadYaml(file) {
  try {
    return yaml.load(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 顶层 id 与 insert 块内的 id 都要算——MCP 的 4 条就嵌在 insert 里。 */
function entryIds(arr) {
  const out = []
  for (const o of arr || []) {
    if (!o) continue
    if (o.id) out.push(o.id)
    for (const inner of o.insert || []) {
      if (inner && inner.id) out.push(inner.id)
    }
  }
  return out
}

if (!fs.existsSync(patchPath)) {
  console.error('[repair] 找不到 ' + patchPath)
  process.exit(2)
}

const current = loadYaml(patchPath)
if (!Array.isArray(current)) {
  console.error('[repair] 当前 patch 解析失败或不是数组：' + patchPath)
  process.exit(2)
}

const have = new Set(entryIds(current))
const missing = REQUIRED.filter((id) => !have.has(id))

const dir = path.dirname(patchPath)
const backups = fs
  .readdirSync(dir)
  .filter((f) => f.startsWith('cordis.patch.yml.bak-'))
  .map((f) => ({ f, s: fs.statSync(path.join(dir, f)).size, m: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.m - a.m)

function findEntry(id) {
  const bySize = [...backups].sort((a, b) => b.s - a.s)
  for (const b of bySize) {
    const doc = loadYaml(path.join(dir, b.f))
    if (!Array.isArray(doc)) continue
    const hit = doc.find((o) => o && o.id === id)
    if (hit) return { entry: hit, from: b.f }
  }
  return null
}

const report = { profile: PROFILE, patch: patchPath, entries: current.length, missing, restored: [], failed: [] }

if (!JSON_OUT) {
  console.log('[repair] patch=' + patchPath)
  console.log('[repair] 当前条目=' + current.length + '  缺失=' + missing.length + (missing.length ? ' → ' + missing.join(', ') : ''))
}

if (missing.length === 0) {
  if (JSON_OUT) console.log(JSON.stringify(report))
  else console.log('[repair] ✅ 无缺失，patch 完整')
  process.exit(0)
}

if (!APPLY) {
  if (JSON_OUT) console.log(JSON.stringify(report))
  else {
    console.log('[repair] 只体检不改文件。要补回请加 --apply')
    process.exitCode = 1
  }
} else {
  const bakName = 'cordis.patch.yml.bak-' + stamp()
  fs.copyFileSync(patchPath, path.join(dir, bakName))
  if (!JSON_OUT) console.log('[repair] 已备份 → ' + bakName)

  const add = []
  for (const id of missing) {
    const found = findEntry(id)
    if (found) {
      add.push(found.entry)
      report.restored.push({ id, from: found.from })
    } else {
      report.failed.push({ id, reason: '备份池里也没有原件' })
    }
  }

  if (add.length > 0) {
    const expected = current.length + add.length
    const text = '\n' + add.map((e) => yaml.dump([e], { lineWidth: -1, noRefs: true })).join('')
    fs.appendFileSync(patchPath, text)
    const verify = loadYaml(patchPath)
    if (!Array.isArray(verify) || verify.length !== expected) {
      fs.copyFileSync(path.join(dir, bakName), patchPath)
      console.error('[repair] ❌ 追加后校验失败，已回滚到备份')
      process.exit(3)
    }
    if (!JSON_OUT) {
      for (const r of report.restored) console.log('[repair] + 补回 ' + r.id + '（来源 ' + r.from + '）')
    }
  }
  for (const f of report.failed) console.error('[repair] ❌ 补不回 ' + f.id + '：' + f.reason)

  if (JSON_OUT) console.log(JSON.stringify(report))
  else {
    const finalDoc = loadYaml(patchPath)
    console.log('[repair] 完成：条目 ' + current.length + ' → ' + (finalDoc ? finalDoc.length : '?'))
    if (report.failed.length > 0) process.exitCode = 1
  }
}

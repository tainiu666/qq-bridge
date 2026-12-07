// 工具开关三方对齐守卫 —— 2026-11-14
// 背景：控制台「工具开关」有三个真源，任何一方漏了就变成哑火开关：
//   ① src/bridge.js 里 const toolFlags = [...]  （后端认哪些键、POST 归一化用）
//   ② config.json 的 socialV2.tools             （实际开关值）
//   ③ public/console.html 的 data-v2-tool       （操作者能点的复选框）
// 2026-11-14 实测：三者是 32 / 32 / 31，控制台漏了 recallMessage、getGroupMembers，
// 等于「撤回消息」「取群成员」两个工具在 UI 上永远关不掉。顺手把 toolMap 也验上：
// 语义键映射到的 qq_* 名字必须真的在 MCP 里注册过，否则开关指的是不存在的工具。
// 用法：npm run check:switches   （失败退出码 1）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')
const MCP = path.join(ROOT, 'src', 'mcp-snowluma-safe.js')
const CONFIG = path.join(ROOT, 'config.json')
const UI = path.join(ROOT, 'public', 'console.html')

const fails = []
const warns = []
const fail = (m) => fails.push(m)
const uniq = (a) => [...new Set(a)]

const bridge = fs.readFileSync(BRIDGE, 'utf8')
const mcp = fs.readFileSync(MCP, 'utf8')
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
const ui = fs.readFileSync(UI, 'utf8')

const tfStart = bridge.indexOf('const toolFlags = [')
const tfEnd = tfStart < 0 ? -1 : bridge.indexOf(']', tfStart)
if (tfStart < 0 || tfEnd < 0) fail('bridge.js 里找不到 const toolFlags = [...]')
const toolFlags = tfStart < 0 ? [] : uniq([...bridge.slice(tfStart, tfEnd).matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]))

const cfgTools = Object.keys(cfg.socialV2?.tools ?? {})
const uiTools = uniq([...ui.matchAll(/data-v2-tool="([a-zA-Z]+)"/g)].map((m) => m[1]))
const registered = uniq([...mcp.matchAll(/'(qq_[a-z_]+)'/g)].map((m) => m[1]))

for (const k of toolFlags) if (!uiTools.includes(k)) fail('控制台缺开关：' + k + '（后端和 config 有，UI 点不到）')
for (const k of uiTools) if (!toolFlags.includes(k)) fail('控制台多开关：' + k + '（UI 有，但后端 toolFlags 不认，点了也不生效）')

for (const k of toolFlags) if (!cfgTools.includes(k)) warns.push('config.socialV2.tools 里没有 ' + k + '（按默认开处理）')
for (const k of cfgTools) if (!toolFlags.includes(k)) fail('config 里有 ' + k + '，但后端 toolFlags 不认（写了也没人读）')

const mapStart = bridge.indexOf('const toolMap = {')
if (mapStart < 0) fail('bridge.js 里找不到 const toolMap = {...}')
else {
  const seg = bridge.slice(mapStart, mapStart + 3000)
  const pairs = [...seg.matchAll(/([A-Za-z]+):\s*'(qq_[a-z_]+)'/g)].map((m) => [m[1], m[2]])
  if (!pairs.length) fail('toolMap 里解析不出任何 语义键 -> qq_* 映射')
  // 2026-12-07「瘦身第二刀」删掉了 qq_send_group_message / qq_send_private_message 两个工具，
  // 但桥接的 /api/send/group|private 端点和控制台开关还在（开关现在只关端点，不放行智能体工具）。
  // 这类「映射目标已退役、端点仍在」的键单独登记：报提示，不算失败。
  const RETIRED_TOOL_MAP = new Map([
    ['sendGroup', 'qq_send_group_message'],
    ['sendPrivate', 'qq_send_private_message'],
  ])
  for (const [flag, tool] of pairs) {
    if (registered.includes(tool)) continue
    if (RETIRED_TOOL_MAP.get(flag) === tool) {
      warns.push('toolMap：' + flag + ' -> ' + tool + ' 已退役（工具已从 MCP 删除，开关只影响 HTTP 端点）')
      continue
    }
    fail('toolMap：' + flag + ' 映射到 ' + tool + '，但 MCP 里没注册这个工具')
  }
  for (const [flag] of pairs) {
    if (toolFlags.includes(flag) && !uiTools.includes(flag)) fail('toolMap 的 ' + flag + ' 在控制台没有开关')
  }
}

for (const w of warns) console.warn('[check:switches] 提示 ' + w)
if (fails.length) {
  console.error('[check:switches] 失败 ' + fails.length + ' 项：')
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log('[check:switches] OK —— 后端 ' + toolFlags.length + ' / config ' + cfgTools.length + ' / 控制台 ' + uiTools.length + '，三方对齐；toolMap 映射的工具名全部已注册')

// 工具开关三方对齐守卫 —— 2026-11-14
// 背景：控制台「工具开关」有三个真源，任何一方漏了就变成哑火开关：
//   ① src/social-tool-flags.js             （桥接、MCP 共用的默认值和归一化）
//   ② config.json 的 socialV2.tools             （实际开关值）
//   ③ public/console.html 的 data-v2-tool       （操作者能点的复选框）
// 2026-11-14 实测：三者是 32 / 32 / 31，控制台漏了 recallMessage、getGroupMembers，
// 等于「撤回消息」「取群成员」两个工具在 UI 上永远关不掉。顺手把 toolMap 也验上：
// 语义键映射到的 qq_* 名字必须真的在 MCP 里注册过，否则开关指的是不存在的工具。
// 用法：npm run check:switches   （失败退出码 1）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS } from '../src/social-tool-flags.js'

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
const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'))
const cfg = fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, '')) : sample
const ui = fs.readFileSync(UI, 'utf8')

const toolFlags = Object.keys(SOCIAL_TOOL_DEFAULTS)
const mcpFlags = mcp.match(/const TOOL_CONFIG_FLAGS = \{([\s\S]*?)\n\};/)?.[1] ?? ''
for (const match of mcpFlags.matchAll(/^\s*(qq_\w+): '(\w+)',/gm)) {
  if (!Object.hasOwn(SOCIAL_TOOL_DEFAULTS, match[2])) fail('MCP 工具 ' + match[1] + ' 缺默认值 ' + match[2])
}
for (const key of toolFlags) {
  if (sample.socialV2?.tools?.[key] !== SOCIAL_TOOL_DEFAULTS[key]) fail('出厂配置与代码默认值不一致：' + key)
}

const cfgTools = Object.keys(cfg.socialV2?.tools ?? {})
const uiTools = uniq([...ui.matchAll(/data-v2-tool="([a-zA-Z]+)"/g)].map((m) => m[1]))
const registered = uniq([...mcp.matchAll(/'(qq_[a-z_]+)'/g)].map((m) => m[1]))

for (const k of toolFlags) if (!uiTools.includes(k)) fail('控制台缺开关：' + k + '（后端和 config 有，UI 点不到）')
for (const k of uiTools) if (!toolFlags.includes(k)) fail('控制台多开关：' + k + '（UI 有，但后端 toolFlags 不认，点了也不生效）')

for (const k of toolFlags) if (!cfgTools.includes(k)) warns.push('config.socialV2.tools 里没有 ' + k + '，默认值为 ' + normalizeSocialToolFlags(cfg.socialV2?.tools)[k])
for (const k of cfgTools) if (!toolFlags.includes(k)) fail('config 里有 ' + k + '，但后端 toolFlags 不认（写了也没人读）')

const mapStart = bridge.indexOf('const toolMap = {')
if (mapStart < 0) fail('bridge.js 里找不到 const toolMap = {...}')
else {
  const seg = bridge.slice(mapStart, mapStart + 3000)
  const pairs = [...seg.matchAll(/([A-Za-z]+):\s*'(qq_[a-z_]+)'/g)].map((m) => [m[1], m[2]])
  if (!pairs.length) fail('toolMap 里解析不出任何 语义键 -> qq_* 映射')
  for (const [flag, tool] of pairs) {
    if (registered.includes(tool)) continue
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

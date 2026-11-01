// 「作息窗口」——QQ 小鲸鱼只在指定时间段出现，窗口外完全静默。
//
// 为什么单独成文件（2026-10-26 用户要求：只在空闲时间出现，高峰时间直接停止）：
//   · 预算角度：deepseek 账号的优惠时段是 北京时间 00:30–08:30（UTC 16:30–00:30），
//     高峰时段全价，QQ 群闲聊不该按全价烧 token；
//   · 行为角度：白天群里人多，机器人一插话就容易把话题带偏。
//
// 2026-10-26 二次改造（用户补充：机器一般只在 09:00–22:00 开机，夜里关机睡觉；周末全天有空）：
//   单窗口不够用了 —— 需要「工作日 09:00–22:00，周末全天」这种按星期分段的规则，
//   所以 data model 升级成 rules 数组；旧的 start/end 单窗口写法仍然兼容（自动当成「每天」。）
//
// 判定口径：**按配置的 IANA 时区**算本地星期 + 分钟数（不依赖宿主机 TZ）：
//   · 同一天内窗口（start <= end）：start <= 分钟 < end
//   · 跨午夜窗口（start > end）：分钟 >= start，或者分钟 < end **且昨天那条规则也命中**
//     （后半句是这次补的：否则"周六 22:00-06:00"会在周日 03:00 被误判，因为 03:00 属于周六那一段）
//   · start === end 视为全天；end 允许写 "24:00"（= 1440，周末全天就靠它）
//   · enabled=false 或整段缺失 → 全天活跃，行为与加这个文件之前完全一致

export const DEFAULT_ACTIVE_WINDOW = Object.freeze({
  enabled: true,
  timeZone: 'Asia/Shanghai',
  rules: [
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '12:00', end: '14:00' },
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '18:00', end: '22:00' },
    { days: ['sat', 'sun'], start: '00:00', end: '24:00' }
  ]
})

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const DAY_LABELS = { sun: '周日', mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六' }

// end 允许 24:00（表示到当天结束），start 不允许。
function parseHM(value, fallback, allowEndOfDay = false) {
  const text = String(value ?? '').trim()
  if (allowEndOfDay && text === '24:00') return 1440
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text)
  if (!m) return fallback
  return Number(m[1]) * 60 + Number(m[2])
}

function normalizeDay(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return null
  const num = Number(text)
  if (Number.isInteger(num) && num >= 0 && num <= 6) return num // 0=周日
  if (Number.isInteger(num) && num >= 1 && num <= 7 && text.length === 1) return num === 7 ? 0 : num // 1-7 视作周一..周日
  const three = text.slice(0, 3)
  const idx = DAY_KEYS.indexOf(three)
  return idx >= 0 ? idx : null
}

function normalizeDays(raw) {
  if (raw === undefined || raw === null) return null // 不写 = 每天
  const list = Array.isArray(raw) ? raw : [raw]
  const days = []
  for (const item of list) {
    const d = normalizeDay(item)
    if (d !== null && !days.includes(d)) days.push(d)
  }
  return days.length ? days.sort((a, b) => a - b) : null
}

function normalizeRule(raw, index) {
  const startText = String(raw?.start ?? '').trim()
  const endText = String(raw?.end ?? '').trim()
  const startMin = parseHM(startText, 0)
  const endMin = parseHM(endText, 1440, true)
  const days = normalizeDays(raw?.days)
  const label = days
    ? `${days.map((d) => DAY_LABELS[DAY_KEYS[d]]).join('/')} ${startText || '00:00'}-${endText || '24:00'}`
    : `每天 ${startText || '00:00'}-${endText || '24:00'}`
  return {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : `rule${index + 1}`,
    days,
    startMin,
    endMin,
    startText: startText || '00:00',
    endText: endText || '24:00',
    label
  }
}

export function normalizeActiveWindow(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const timeZone = typeof src.timeZone === 'string' && src.timeZone.trim() ? src.timeZone.trim() : DEFAULT_ACTIVE_WINDOW.timeZone
  const enabled = src.enabled !== false
  let rules = null
  if (Array.isArray(src.rules) && src.rules.length) {
    rules = src.rules.filter((r) => r && typeof r === 'object').map((r, i) => normalizeRule(r, i))
  } else if (src.start !== undefined || src.end !== undefined) {
    // 旧写法兼容：{ start, end } 视为每天同一段
    rules = [normalizeRule({ start: src.start, end: src.end }, 0)]
  }
  if (!rules || !rules.length) rules = DEFAULT_ACTIVE_WINDOW.rules.map((r, i) => normalizeRule(r, i))
  return { enabled, timeZone, rules }
}

// 本地星期（0=周日）+ 分钟数，用 Intl 换算，非法时区回落宿主机本地时间。
function localClockParts(nowMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(nowMs))
    const weekdayText = (parts.find((p) => p.type === 'weekday')?.value ?? '').slice(0, 3).toLowerCase()
    const hour = Number(parts.find((p) => p.type === 'hour')?.value)
    const minute = Number(parts.find((p) => p.type === 'minute')?.value)
    const dayIndex = DAY_KEYS.indexOf(weekdayText)
    if (dayIndex >= 0 && Number.isInteger(hour) && Number.isInteger(minute)) {
      return { day: dayIndex, minutes: hour * 60 + minute }
    }
  } catch {
    // 时区名非法 → 退回宿主机本地时间，不让作息判定因为配置写错而整段崩掉。
  }
  const d = new Date(nowMs)
  return { day: (d.getDay() + 7) % 7, minutes: d.getHours() * 60 + d.getMinutes() }
}

function ruleCoversDay(rule, day) {
  return rule.days === null || rule.days.includes(day)
}

function ruleCoversNow(rule, day, minutes) {
  if (!ruleCoversDay(rule, day)) return false
  if (rule.startMin === rule.endMin) return true // 全天
  if (rule.startMin < rule.endMin) return minutes >= rule.startMin && minutes < rule.endMin
  // 跨午夜：今天 start 之后的一段
  if (minutes >= rule.startMin) return true
  // 或者今天 end 之前的那段 —— 但它属于「昨天」的规则，必须昨天也命中
  const yesterday = (day + 6) % 7
  return minutes < rule.endMin && ruleCoversDay(rule, yesterday)
}

function minutesUntilNextChange(spec, day, minutes, active) {
  // 活跃：等当前这条规则的 end（跨午夜时 end 在明天）
  if (active) {
    let best = Infinity
    for (const rule of spec.rules) {
      if (!ruleCoversNow(rule, day, minutes)) continue
      if (rule.startMin === rule.endMin) continue // 全天，没有切换点
      let delta = (rule.endMin - minutes + 1440) % 1440
      if (delta === 0) delta = 1440
      if (delta < best) best = delta
    }
    return (Number.isFinite(best) ? best : 0) * 60000
  }
  // 静默：找未来 8 天内最近的一个 start
  let best = Infinity
  for (let offset = 0; offset < 8; offset += 1) {
    const dayAt = (day + offset) % 7
    for (const rule of spec.rules) {
      if (!ruleCoversDay(rule, dayAt)) continue
      if (rule.startMin === rule.endMin) continue
      let delta = offset * 1440 + rule.startMin - minutes
      if (delta <= 0) delta += 1440
      if (delta < best) best = delta
    }
  }
  return (Number.isFinite(best) ? best : 0) * 60000
}

export function activeWindowState(cfg, nowMs = Date.now()) {
  const spec = normalizeActiveWindow(cfg?.activeWindow)
  const { day, minutes } = localClockParts(nowMs, spec.timeZone)
  const label = spec.rules.map((r) => r.label).join(' + ')
  if (!spec.enabled) {
    return { enabled: false, active: true, rules: spec.rules, start: '', end: '', timeZone: spec.timeZone, minutes, weekday: day, untilNextChangeMs: 0, label: `全天（作息窗口已关闭）· ${spec.timeZone}` }
  }
  const active = spec.rules.some((rule) => ruleCoversNow(rule, day, minutes))
  return {
    enabled: true,
    active,
    rules: spec.rules,
    start: spec.rules[0]?.startText ?? '',
    end: spec.rules[spec.rules.length - 1]?.endText ?? '',
    timeZone: spec.timeZone,
    minutes,
    weekday: day,
    untilNextChangeMs: minutesUntilNextChange(spec, day, minutes, active),
    label: `${label}·${spec.timeZone}`
  }
}

export function isActiveNow(cfg, nowMs = Date.now()) {
  return activeWindowState(cfg, nowMs).active
}

export function formatWait(ms) {
  const m = Math.max(0, Math.round(Number(ms) / 60000))
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  const rest = m % 60
  return rest ? `${h} 小时 ${rest} 分钟` : `${h} 小时`
}

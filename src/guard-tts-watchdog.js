// TTS 看门狗（guard.mjs）的纯决策模块。
// 不读写文件、不执行 netstat/taskkill、不读写租约、不写日志、不持有计时状态；
// 心跳文本解析、空闲/无心跳阈值判定与租约优先级都在这里，运行副作用由 guard.mjs 注入或装配。
// 因此 import 本模块没有副作用，可离线直接单测。

/** 没有任何心跳记录时的兜底宽限：15 分钟（与 guard 原行为一致）。 */
export const TTS_NO_HEART_MS = 15 * 60000

/** idleMs 缺省/非法时回落的空闲阈值：2 分钟（与桥接/voice-ensure 默认一致）。 */
export const TTS_DEFAULT_IDLE_MS = 120000

/** 纯模块自带的租约判定默认值：与 voice-ensure.js 的默认常量保持一致。 */
export const TTS_DEFAULT_BOOT_WAIT_MS = 90000
export const TTS_DEFAULT_SING_LEASE_TTL_MS = 15 * 60000

/**
 * 解析心跳文件（gsv-lastuse.json）原文：新格式 { at }，旧格式直接是数字；坏内容/缺失当没有心跳。
 * 只接收文本，不读真实文件；guard.readTtsLastUse 负责读文件后委托到这里。
 */
export function parseTtsLastUse(text) {
  try {
    const raw = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''))
    const at = Number(typeof raw === 'number' ? raw : (raw && raw.at))
    return Number.isFinite(at) && at > 0 ? at : 0
  } catch { return 0 }
}

/** 启动中的 TTS 租约（纯判定，默认窗口与 voice-ensure 默认一致；guard 会注入真实版本）。 */
function defaultIsStartingTtsLease(lease, now) {
  if (lease?.holder !== 'tts' || lease.note !== 'starting') return false
  const at = Number(lease.at)
  return at > 0 && now >= at && now - at < TTS_DEFAULT_BOOT_WAIT_MS
}

/** 活跃唱歌租约（纯判定，默认 TTL 与 voice-ensure 默认一致；guard 会注入真实版本）。 */
function defaultIsActiveSingLease(lease, now) {
  if (!lease || lease.holder !== 'sing') return false
  const at = Number(lease.at)
  if (!Number.isFinite(at) || at <= 0) return false
  return now - at < TTS_DEFAULT_SING_LEASE_TTL_MS
}

/**
 * 看门狗单轮决策（纯函数，单测直接覆盖）。返回 { action, noHeartSince }：
 *   tts-starting  TTS 启动租约还在窗口内 → 本轮什么都不做（先于监听检查）
 *   idle          端口没在听（顺手清陈旧租约，活跃 sing 租约保留）
 *   sing-busy     唱歌租约活跃 → 本轮什么都不做
 *   wait          还没到空闲阈值
 *   count         没有心跳记录，开始计宽限
 *   grace         宽限期内
 *   reap-idle     空闲到点，可以回收
 *   reap-no-heart 无心跳超时，可以回收
 *   reap-blocked  该回收但认不出进程归属 → 跳过（不碰别人的进程）
 *
 * isStartingTtsLease / isActiveSingLease 是纯租约判定，guard.mjs 注入 voice-ensure 的实现
 * （沿用同一套 BOOT_WAIT_MS / SING_LEASE_TTL_MS 配置）；不传时使用本模块的默认纯判定。
 */
export function ttsWatchdogDecision({
  now = Date.now(),
  listening = false,
  verified = true,
  lastUseAt = 0,
  noHeartSince = 0,
  idleMs = TTS_DEFAULT_IDLE_MS,
  graceMs = TTS_NO_HEART_MS,
  lease = null,
  isStartingTtsLease = defaultIsStartingTtsLease,
  isActiveSingLease = defaultIsActiveSingLease
} = {}) {
  const starting = typeof isStartingTtsLease === 'function' ? isStartingTtsLease : defaultIsStartingTtsLease
  const singing = typeof isActiveSingLease === 'function' ? isActiveSingLease : defaultIsActiveSingLease
  if (starting(lease, now)) return { action: 'tts-starting', noHeartSince: 0 }
  if (!listening) return { action: 'idle', noHeartSince: 0 }
  if (singing(lease, now)) return { action: 'sing-busy', noHeartSince }
  const at = Number(lastUseAt)
  const idleLimit = Number(idleMs) > 0 ? Number(idleMs) : TTS_DEFAULT_IDLE_MS
  if (Number.isFinite(at) && at > 0) {
    const idle = now - at
    if (idle >= idleLimit) return { action: verified ? 'reap-idle' : 'reap-blocked', noHeartSince: 0, idle }
    return { action: 'wait', noHeartSince: 0, idle }
  }
  if (!noHeartSince) return { action: 'count', noHeartSince: now }
  const waited = now - Number(noHeartSince)
  const graceLimit = Number(graceMs) > 0 ? Number(graceMs) : TTS_NO_HEART_MS
  if (waited >= graceLimit) return { action: verified ? 'reap-no-heart' : 'reap-blocked', noHeartSince: 0, waited }
  return { action: 'grace', noHeartSince }
}

/** 回收原因文案（纯格式化，guard 只把它写进日志/交给 reapTts）。 */
export function ttsWatchdogReapReason(decision) {
  if (!decision || decision.action !== 'reap-idle') return '无心跳超时'
  return '空闲 ' + Math.round(Number(decision.idle || 0) / 60000) + ' 分钟'
}

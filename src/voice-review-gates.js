// 语音发送复核闸门（纯函数，无 IO/配置依赖）。
// 规则：默认嗓子 + auto 只有「确证语速正常」才能走轻检；语速未知必须升级深度复核并留下可见原因。
// 显式关闭（asrCoverage=false、reviewMode=off/false）保留原语义；不把未知语速显示成「正常」。
export const VOICE_NORMAL_CPS_MIN = 2;
export const VOICE_NORMAL_CPS_MAX = 6.2;

export function voiceCpsFromMetrics(metrics) {
  const chars = Number(metrics?.chars);
  const speech = Number(metrics?.speech);
  return Number.isFinite(chars) && Number.isFinite(speech) && chars > 0 && speech > 0
    ? chars / speech
    : null;
}

export function resolveVoiceReviewGates({ reviewed, isDefaultVoice = false, forceDeep = false, cfg = {} } = {}) {
  const cps = voiceCpsFromMetrics(reviewed?.metrics);
  const speedUnknown = cps == null;
  const normalSpeed = !speedUnknown && cps >= VOICE_NORMAL_CPS_MIN && cps <= VOICE_NORMAL_CPS_MAX;
  const reviewOff = reviewed?.enabled === false || cfg.reviewMode === 'off' || cfg.reviewMode === false;
  const fullRequested = cfg.reviewMode === 'full';

  // 显式关闭保留旧语义：未知语速不再额外升级；已知异常语速仍会触发深度复核。
  const deepTrigger = reviewOff
    ? (!speedUnknown && !normalSpeed)
    : (fullRequested || !normalSpeed);
  const deepCheck = !!forceDeep || !isDefaultVoice || deepTrigger;

  const asrMode = cfg.asrCoverage === true ? 'always' : (cfg.asrCoverage === false ? 'off' : 'auto');
  // 非默认嗓子 / 已知语速越界 /（非显式关闭时）语速未知，都需要回读。
  const suspicious = !isDefaultVoice
    || (!speedUnknown && (cps < VOICE_NORMAL_CPS_MIN || cps > VOICE_NORMAL_CPS_MAX))
    || (!reviewOff && speedUnknown);
  const runAsr = asrMode === 'always' || (asrMode === 'auto' && suspicious);

  // 默认嗓子在 auto 下因语速未知从轻检升级为深度复核，作为可见降级记录。
  const degradedToDeep = !reviewOff && !fullRequested && isDefaultVoice && speedUnknown;

  let deepSkip = null;
  if (!deepCheck) {
    deepSkip = reviewOff ? '显式关闭（reviewMode=off）' : '默认嗓子且语速正常（reviewMode=auto）';
  }
  const degradedNote = degradedToDeep
    ? '语速未知（metrics 缺失或非正），已降级为深度复核（reviewMode=auto）'
    : null;

  let asrSkip = null;
  if (!runAsr) {
    if (asrMode === 'off') asrSkip = '未开启';
    else if (speedUnknown) asrSkip = '语速未知（metrics 缺失或非正）';
    else asrSkip = '语速正常 ' + cps.toFixed(1) + ' 字/秒';
  }

  return {
    cps, speedUnknown, normalSpeed, reviewOff, fullRequested,
    deepCheck, asrMode, suspicious, runAsr, degradedToDeep,
    deepSkip, degradedNote, asrSkip,
  };
}

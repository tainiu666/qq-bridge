// X（推特）抓取策略：默认匿名，不借用登录态，降低账号被风控封禁的风险。
// 账号模式仅作为显式 opt-in：config.socialV2.x.useAccount=true 或 QQB_X_USE_ACCOUNT=1。

const X_ACCOUNT_HOST_RE = /(^|\.)(x\.com|twitter\.com)$/i;

export function isXAccountHost(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    return X_ACCOUNT_HOST_RE.test(host);
  } catch { return false; }
}

export function xAccountFetchEnabled(conf = null, env = process.env) {
  const raw = String(env?.QQB_X_USE_ACCOUNT ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return conf?.socialV2?.x?.useAccount === true;
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function xPipelineOptions(conf = null) {
  const x = conf?.socialV2?.x || {};
  return {
    cacheTtlMs: clampNumber(x.cacheTtlMs, 10 * 60 * 1000, 30 * 1000, 24 * 3600 * 1000),
    failureCacheTtlMs: clampNumber(x.failureCacheTtlMs, 45 * 1000, 5 * 1000, 10 * 60 * 1000),
    minGapMs: clampNumber(x.minIntervalMs, 100, 0, 60 * 1000),
    maxGapJitterMs: clampNumber(x.maxJitterMs, 50, 0, 10 * 1000),
    backoffMs: clampNumber(x.backoffMs, 30 * 1000, 1000, 10 * 60 * 1000),
    maxBackoffMs: clampNumber(x.maxBackoffMs, 10 * 60 * 1000, 60 * 1000, 60 * 60 * 1000),
  };
}

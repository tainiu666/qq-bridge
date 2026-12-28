import { ytdlpPlatform } from './ytdlp-video.js';
import { isXAccountHost, xAccountFetchEnabled } from './x-policy.js';

// 站点固定浏览器 profile 名与浏览后端选择（从 bridge.js 顶层拆出）。
export function siteProfileKeyV2(target) {
  try {
    const host = new URL(String(target || '')).hostname.toLowerCase();
    if (/(^|\.)douyin\.com$/.test(host)) return 'douyin';
    if (/(^|\.)xiaohongshu\.com$|(^|\.)xhslink\.com$/.test(host)) return 'xiaohongshu';
    if (/(^|\.)baidu\.com$/.test(host)) return 'BaiduTieba';
    if (/(^|\.)x\.com$|(^|\.)twitter\.com$/.test(host)) return 'X';
    if (ytdlpPlatform(target) === 'bilibili') return 'bilibili';
    if (/(^|\.)zhihu\.com$/.test(host)) return 'zhihu';
    if (/(^|\.)weibo\.com$|(^|\.)weibo\.cn$/.test(host)) return 'weibo';
    return 'web';
  } catch { return 'web'; }
}

// 浏览后端选择：native(现有 Chrome) / ego(ego lite) / mixed(按站点)。
// 优先级：环境变量 QQB_BROWSE_BACKEND > config.socialV2.browse.backend > native。
export function browseBackendForV2(target, conf) {
  const c = conf || {};
  const b = String(process.env.QQB_BROWSE_BACKEND || (c.socialV2 && c.socialV2.browse && c.socialV2.browse.backend) || 'native').toLowerCase();
  // X 匿名模式：即使配置要求 ego，也不拿登录态真档案去刷 x.com。
  if (isXAccountHost(target) && !xAccountFetchEnabled(c)) return 'native';
  if (b === 'ego') return 'ego';
  if (b === 'mixed') {
    try {
      const host = new URL(String(target || '')).hostname.toLowerCase();
      const list = (c.socialV2 && c.socialV2.browse && Array.isArray(c.socialV2.browse.egoHosts) ? c.socialV2.browse.egoHosts : ['x.com', 'twitter.com', 'instagram.com']).map((s) => String(s).toLowerCase());
      return list.some((d) => host === d || host.endsWith('.' + d)) ? 'ego' : 'native';
    } catch { return 'native'; }
  }
  return 'native';
}


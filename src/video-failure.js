// 视频下载失败的统一归类与用户可见提示。纯函数，便于离线回归。
const SOURCE_RE = /content_unavailable|帖子不存在|已删除|设为私密|需要登录|未向公开嵌入接口提供|成人或敏感|敏感内容|NOT_FOUND|Unavailable|\b404\b|No video could be found/i;
const LIMIT_RE = /超过.*上限|too large|maxBytes|ERR_RESPONSE_TOO_LARGE|超过回传限制/i;
const NETWORK_RE = /请求超时|超时|ETIMEDOUT|ECONNRESET|ECONNABORTED|socket hang up|socket disconnected|TLS|fetch failed|EAI_AGAIN|ENETUNREACH|UND_ERR|ERR_RESPONSE_INTERRUPTED|ERR_STREAM_PREMATURE_CLOSE|网络/i;

export function classifyVideoFailure(reason, url = '') {
  const text = String(reason ?? '');
  if (SOURCE_RE.test(text)) return { kind: 'source', label: '源内容不可用' };
  if (LIMIT_RE.test(text)) return { kind: 'limit', label: '超过限制' };
  if (NETWORK_RE.test(text)) return { kind: 'network', label: '网络超时' };
  return { kind: 'unknown', label: '解析失败' };
}

export function isXUrl(url) {
  return /(?:^|\/\/|\.)(?:x|twitter)\.com\//i.test(String(url || ''));
}

export function videoFailureUserHint(reason, { url = '', platform = '这个平台' } = {}) {
  const { kind } = classifyVideoFailure(reason, url);
  const plat = platform || (isXUrl(url) ? 'X' : '这个平台');
  const x = isXUrl(url) || plat === 'X';
  if (kind === 'source') {
    return x
      ? '这条 X 帖子公开接口拿不到（可能已删除、设为私密、需要登录或受成人/敏感内容限制），不是桥接卡住；重发同一个链接也没用。'
      : '这条' + plat + '内容公开接口拿不到（可能已删除、设私密或需要登录），重发同一个链接也没用。';
  }
  if (kind === 'network') {
    return '下载这条' + (x ? ' X ' : plat) + '视频时网络超时或断开，等一会儿再重新发一次；失败后 60 秒内的重发会被跳过。';
  }
  if (kind === 'limit') {
    return '这个' + (x ? ' X ' : plat) + '视频超过大小上限，我没发。';
  }
  return '这条' + (x ? ' X ' : plat) + '链接解析不出可下载的媒体，先记下了。';
}

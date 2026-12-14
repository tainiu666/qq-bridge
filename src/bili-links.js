import { biliPartNumber } from './video-delivery.js';

// QQ 短链的 302 可能把用户追加的 ?p=2 改回 p=1。只取跳转中的视频号，
// 显式指定的分 P 以原链接为准。普通短链仍由下载器处理，避免多一次请求。
export async function resolveBiliPartUrl(value, request = fetch) {
  const part = biliPartNumber(value);
  if (!part) return value;
  const url = new URL(value);
  if (!/^(?:b23\.tv|bili2233\.cn)$/i.test(url.hostname)) return value;
  if (url.port || url.username || url.password || !/^\/[a-z0-9_-]+\/?$/i.test(url.pathname)) {
    throw new Error('B 站分 P 短链格式无效');
  }
  url.protocol = 'https:';
  const response = await request(url.href, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (response.status >= 300 && response.status < 400 && location) {
    const dest = new URL(location, url);
    const video = /^\/video\/(BV[a-z0-9]{10}|av\d+)\/?$/i.exec(dest.pathname);
    if (video && /^(?:www\.|m\.)?bilibili\.com$/i.test(dest.hostname) && /^https?:$/.test(dest.protocol)) {
      return 'https://www.bilibili.com/video/' + video[1] + '?p=' + part;
    }
  }
  throw new Error('短链没有返回可核对分 P 的 B 站视频地址');
}

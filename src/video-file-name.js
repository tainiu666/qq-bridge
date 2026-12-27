import fs from 'node:fs';
import path from 'node:path';

// 域名匹配只认主机名后缀，不要用裸子串（否则 ?x=1 会被当成 X，"bibliography" 会被当成 B 站）。
const HOST_RULES = [
  ['bili', /(?:^|\.)(?:bilibili\.com|b23\.tv|bili2233\.cn|bili2233\.com)$/i],
  ['x', /(?:^|\.)(?:x\.com|twitter\.com|t\.co)$/i],
  ['douyin', /(?:^|\.)(?:douyin\.com|iesdouyin\.com)$/i],
  ['xiaohongshu', /(?:^|\.)(?:xiaohongshu\.com|xhslink\.com)$/i],
  ['kuaishou', /(?:^|\.)(?:kuaishou\.com)$/i],
  ['weibo', /(?:^|\.)(?:weibo\.com|weibo\.cn|t\.cn)$/i],
  ['instagram', /(?:^|\.)(?:instagram\.com)$/i],
  ['tiktok', /(?:^|\.)(?:tiktok\.com)$/i],
  ['reddit', /(?:^|\.)(?:reddit\.com|redd\.it)$/i],
  ['youtube', /(?:^|\.)(?:youtube\.com|youtu\.be)$/i],
];

// 中文平台名/内部平台 key 的提示匹配；同样避免裸单字母误伤。
const HINT_RULES = [
  ['bili', /b站|哔哩|bilibili|^bili$/i],
  ['x', /^x$|twitter|推特/i],
  ['douyin', /抖音|douyin/i],
  ['xiaohongshu', /小红书|xiaohongshu/i],
  ['kuaishou', /快手|kuaishou/i],
  ['weibo', /微博|weibo/i],
  ['instagram', /instagram/i],
  ['tiktok', /tiktok/i],
  ['reddit', /reddit/i],
  ['youtube', /youtube|youtu\.be/i],
];

function hostOf(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try { return new URL(raw).hostname.replace(/^www\./i, ''); } catch {}
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s:]+)/i.exec(raw);
  return m ? m[1].replace(/^www\./i, '') : '';
}

export function platformKeyForVideo(url = '', hint = '') {
  const host = hostOf(url);
  if (host) {
    for (const [key, re] of HOST_RULES) if (re.test(host)) return key;
  }
  const h = String(hint || '').trim();
  if (h) {
    for (const [key, re] of HINT_RULES) if (re.test(h)) return key;
  }
  return 'other';
}

export function videoIdForUrl(url = '', platform = '') {
  const u = String(url || '');
  if (platform === 'x') return /\/status\/(\d+)/.exec(u)?.[1] || '';
  if (platform === 'bili') return /(BV[0-9A-Za-z]{8,12})/.exec(u)?.[1] || /\/av(\d+)/i.exec(u)?.[1] || /(?:b23\.tv|bili2233\.cn)\/([0-9A-Za-z_-]+)/i.exec(u)?.[1] || '';
  if (platform === 'douyin') return /\/video\/(\d+)/.exec(u)?.[1] || /(?:douyin\.com|v\.douyin\.com)\/([A-Za-z0-9_-]+)/.exec(u)?.[1] || '';
  try { const pathname = new URL(u).pathname; return pathname.split('/').filter(Boolean).pop() || ''; } catch { return ''; }
}

export function formatVideoStamp(now = Date.now()) {
  const d = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const seqByBucket = new Map();

/** 统一命名：<平台>_<YYYYMMDD-HHmmss>_<序号>_<来源ID>.<扩展名> */
export function makeVideoFileName({ dir = '', url = '', platform = '', hint = '', id = '', ext = '.mp4', now = Date.now() } = {}) {
  const plat = platformKeyForVideo(url, platform || hint);
  const stamp = formatVideoStamp(now);
  const safeExt = /^\.[a-z0-9]{1,5}$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.mp4';
  const bucket = plat + '|' + stamp;
  let seq = seqByBucket.get(bucket) || 0;
  const rawId = String(id || videoIdForUrl(url, plat) || '').replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 32);
  let name = '';
  for (let tries = 0; tries < 100; tries++) {
    seq++;
    name = plat + '_' + stamp + '_' + String(seq).padStart(2, '0') + (rawId ? '_' + rawId : '') + safeExt;
    if (!dir || !fs.existsSync(path.join(dir, name))) break;
  }
  seqByBucket.set(bucket, seq);
  if (seqByBucket.size > 500) {
    for (const k of seqByBucket.keys()) { seqByBucket.delete(k); if (seqByBucket.size <= 300) break; }
  }
  return name;
}

/** 把已下载的视频重命名为平台/时间/顺序名；改名失败时保留原名，不影响发送。 */
export function nameVideoFile(file, { url = '', platform = '', hint = '', id = '', now = Date.now() } = {}) {
  const src = String(file || '');
  if (!src) return src;
  try {
    if (!fs.existsSync(src)) return src;
    const dir = path.dirname(src);
    const ext = path.extname(src) || '.mp4';
    const name = makeVideoFileName({ dir, url, platform, hint, id, ext, now });
    const target = path.join(dir, name);
    if (target === src) return src;
    fs.renameSync(src, target);
    return target;
  } catch { return src; }
}

export function isNamedVideoFile(file) {
  return /^(?:bili|x|douyin|xiaohongshu|kuaishou|weibo|instagram|tiktok|reddit|youtube|other)_\d{8}-\d{6}_\d{2,}(?:_[0-9A-Za-z_-]+)?\.[a-z0-9]{1,5}$/i.test(path.basename(String(file || '')));
}

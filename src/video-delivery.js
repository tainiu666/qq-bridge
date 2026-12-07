import fs from 'node:fs';
import crypto from 'node:crypto';

const RECENT_MS = 10 * 60 * 1000;
const ACTIVE_MS = 30 * 60 * 1000;
const FILE_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 512;
const FINAL = new Set(['sent', 'fallback', 'unconfirmed']);
// 运维事件账本与去重/发送记录用**不同的窗口**：失败和去重命中不会因为 10 分钟去重窗口过期就被抹掉，
// 但也不会无限增长（2 小时 / 240 条，超出截断）。
const EVENT_MS = 2 * 60 * 60 * 1000;
const MAX_EVENTS = 240;
const EVENT_STATUS = new Set(['queued', 'processing', 'sending', 'sent', 'fallback', 'unconfirmed', 'failed', 'deduped']);

export function videoSourceId(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return ''; }
  if (!['http:', 'https:'].includes(url.protocol)) return '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const page = url.pathname.replace(/\/+$/, '');
  const bili = /^(?:\/video)?\/(BV[0-9A-Za-z]{8,12}|av\d+)$/i.exec(page);
  if (bili && /(^|\.)bilibili\.com$/.test(host)) return `bili:${bili[1]}:${url.searchParams.get('p') || '1'}`;
  if (/(^|\.)(?:x|twitter)\.com$/.test(host)) {
    const post = /\/status\/(\d+)(?:\/video\/(\d+))?(?:\/|$)/i.exec(page);
    if (post) return `x:${post[1]}:${post[2] || '1'}`;
  }
  if (host === 'video.twimg.com') {
    const media = /^\/(ext_tw_video|amplify_video)\/(\d+)\//.exec(page);
    const gif = /^\/tweet_video\/([\w-]+)\.mp4$/i.exec(page);
    if (media) return `x-media:${media[1]}:${media[2]}`;
    if (gif) return 'x-gif:' + gif[1];
  }
  if (/(^|\.)douyin\.com$/.test(host)) {
    const post = /\/(?:video|share\/video)\/(\d+)$/.exec(page);
    if (post) return 'douyin:' + post[1];
  }
  // 只去掉分享跟踪字段，保留分集、媒体位次和其它会改变资源的参数。
  for (const name of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|share_source|spm_id_from|vd_source|share_token|share_app_id)$/i.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  // 持久化只需要比对用的指纹，签名链接与查询参数不必写进账本。
  return 'url:' + crypto.createHash('sha256').update(host + page + url.search).digest('hex');
}

export async function videoFileId(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return 'file:' + hash.digest('hex');
}

// 运维视图只认白名单字段。指纹（ids）、来源 URL、文件路径、正文、令牌都不许离开这个模块：
// 事件里只留「会话 / 来源类别 / 状态 / 原因 / 时间」。
function cleanScope(value) {
  const text = typeof value === 'string' ? value : '';
  return /^(?:group|private):\d{4,20}(?:\.guest)?$/.test(text) ? text : '其他会话';
}

// 源类型优先认「视频平台 ID」：同一条记录常常同时带文件哈希和平台指纹，
// 文件哈希只是兜底，不能因为排在前面就把 B 站投稿标成「本地文件」。
function sourceKind(ids) {
  const list = Array.isArray(ids) ? ids : [];
  const has = (prefixes) => list.some((id) => typeof id === 'string' && prefixes.some((p) => id.startsWith(p)));
  if (has(['bili:'])) return 'B站';
  if (has(['x:', 'x-media:', 'x-gif:'])) return 'X/Twitter';
  if (has(['douyin:'])) return '抖音';
  if (has(['url:'])) return '网页视频';
  if (has(['file:'])) return '本地文件';
  return '其他来源';
}

// note / source 只能是固定白名单里的文案：历史文件里出现过的自由文本
// （可能夹着来源 URL、查询参数）一律收口成「历史记录」，绝不带出原文。
const DEDUPE_REASONS = {
  claim: '发送前占用',
  'bili-job': 'B站投稿任务',
  'dyx-job': '抖音视频任务',
  'video-gif': '视频转 GIF',
  precheck: '发送前预检',
};
const STATUS_TEXT = {
  queued: '已排队',
  processing: '处理中',
  sending: '发送中',
  sent: '已发送',
  fallback: '替代预览',
  unconfirmed: '未确认',
  failed: '明确失败',
  deduped: '去重命中',
};
const FIXED_NOTES = ['QQ 回执未确认', '已发出替代预览', '视频与替代预览均未发出'];
const DEDUPE_NOTE_RE = /^重复命中（(?:发送前占用|B站投稿任务|抖音视频任务|视频转 GIF|发送前预检)；原状态：(?:已排队|处理中|发送中|已发送|替代预览|未确认|明确失败|去重命中|未知)）$/;

function dedupeNote(reason, status) {
  const label = Object.hasOwn(DEDUPE_REASONS, reason) ? DEDUPE_REASONS[reason] : DEDUPE_REASONS.claim;
  return '重复命中（' + label + '；原状态：' + (STATUS_TEXT[status] || '未知') + '）';
}

function normalizeNote(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text) return '';
  if (FIXED_NOTES.includes(text)) return text;
  if (DEDUPE_NOTE_RE.test(text)) return text;
  return '历史记录';
}

export function createVideoDeliveryTracker({ file, write, now = Date.now, log = () => {} } = {}) {
  let records = [];
  let sources = [];
  let events = [];
  let loaded = false;
  const keys = (values) => [...new Set(values.filter((value) => typeof value === 'string' && value))];
  function prune() {
    const at = now();
    records = records.filter((row) => at - row.at < (FINAL.has(row.status) ? RECENT_MS : ACTIVE_MS));
    sources = sources.filter((row) => at - row.at < FILE_MS).slice(-MAX_HISTORY);
    events = events.filter((row) => at - row.at < EVENT_MS).slice(-MAX_EVENTS);
  }
  function pushEvent(status, scope, ids, note = '') {
    if (!EVENT_STATUS.has(status)) return;
    events.push({ at: now(), status, scope: cleanScope(scope), source: sourceKind(ids), note: normalizeNote(note) });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  }
  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      records = (Array.isArray(saved.records) ? saved.records : []).filter((row) => row && Array.isArray(row.ids))
        .map((row) => row.status === 'sending' ? { ...row, status: 'unconfirmed' } : row);
      sources = (Array.isArray(saved.sources) ? saved.sources : []).filter((row) => row && Array.isArray(row.ids));
      // 旧文件没有 events 字段；有的话也只接受白名单字段，防止历史数据里混进指纹。
      events = (Array.isArray(saved.events) ? saved.events : [])
        .filter((row) => row && EVENT_STATUS.has(row.status) && Number.isFinite(Number(row.at)))
        .map((row) => ({
          at: Number(row.at),
          status: row.status,
          scope: cleanScope(row.scope),
          source: typeof row.source === 'string' ? row.source : '其他来源',
          note: normalizeNote(row.note),
        }));
    } catch (error) {
      if (error.code !== 'ENOENT') log('[video] 读取发送记录失败：' + (error.code || error.message));
    }
    prune();
  }
  function save() {
    if (!file || !write) return;
    prune();
    try { write(file, { records: records.filter((row) => FINAL.has(row.status) || row.status === 'sending').slice(-MAX_HISTORY), sources, events }); }
    catch (error) { log('[video] 保存发送记录失败：' + (error.code || error.message)); }
  }
  function lookup(key, ids, own) {
    load();
    prune();
    return records.find((row) => row !== own && row.key === key && ids.some((id) => id && row.ids.includes(id)));
  }
  function claim(key, ids, status, own) {
    const identities = keys([...(own?.ids || []), ...ids]);
    const existing = lookup(key, identities, own);
    if (existing) {
      // claim 冲突本身就是去重决策。纯查询请走 lookup，那条路径保持零副作用。
      pushEvent('deduped', key, identities, dedupeNote('claim', existing.status));
      save();
      return { existing };
    }
    const record = own || { key };
    Object.assign(record, { ids: identities, status, at: now() });
    if (!records.includes(record)) records.push(record);
    pushEvent(status, key, identities);
    // 记录本身仍按原规则只在 sending 时落盘（去重语义不变）；事件单独落盘，
    // 这样重启后仍能看到「刚排过队/刚处理过」，而不是只剩最终那一两条。
    save();
    return { record };
  }
  function finish(record, result) {
    const note = result.status === 'unconfirmed' ? 'QQ 回执未确认'
      : result.status === 'fallback' ? '已发出替代预览'
        : result.status === 'failed' ? '视频与替代预览均未发出'
          : '';
    const scope = record?.key;
    const identities = record?.ids;
    if (FINAL.has(result.status)) Object.assign(record, result, { at: now() });
    else records = records.filter((row) => row !== record);
    pushEvent(result.status, scope, identities, note);
    save();
  }
  function release(record) {
    if (record && !FINAL.has(record.status) && record.status !== 'sending') {
      records = records.filter((row) => row !== record);
    }
  }
  function remember(key, hash, ids) {
    load();
    const previous = sourceIds(key, hash);
    const merged = keys([...previous, ...ids]);
    if (!merged.length) return;
    sources = sources.filter((row) => row.key !== key || row.hash !== hash);
    sources.push({ key, hash, ids: merged, at: now() });
    save();
  }
  function sourceIds(key, hash) {
    load();
    return sources.find((row) => row.key === key && row.hash === hash && now() - row.at < FILE_MS)?.ids || [];
  }
  // 运维只读快照：最新在前、有界、脱敏。不含任何指纹/URL/路径/正文/令牌。
  function snapshot({ limit = 60 } = {}) {
    load();
    prune();
    const size = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 60));
    const counts = {};
    for (const row of events) counts[row.status] = (counts[row.status] || 0) + 1;
    return {
      at: now(),
      retentionMs: EVENT_MS,
      maxEvents: MAX_EVENTS,
      counts,
      events: events.slice(-size).reverse().map((row) => ({
        at: row.at,
        status: row.status,
        scope: row.scope,
        source: row.source,
        note: normalizeNote(row.note),
      })),
    };
  }
  // 显式提前退出的路径（lookup 命中就直接 return，走不到 claim）用这个补记账；
  // 「攒视频」这类仅查询仍然只调 lookup，不产生任何副作用。
  function recordDedupe(record, ids, reason) {
    if (!record || typeof record !== 'object') return false;
    const identities = keys([...(Array.isArray(record.ids) ? record.ids : []), ...(Array.isArray(ids) ? ids : [])]);
    pushEvent('deduped', record.key, identities, dedupeNote(reason, record.status));
    save();
    return true;
  }
  return { lookup, claim, finish, release, remember, sourceIds, recordDedupe, snapshot };
}

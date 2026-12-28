import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSharedNativePipe, reportNativePipeFailure } from './native-pipe.js';

export const VIDEO_DEDUPE_MS = 10 * 60 * 1000;
const ACTIVE_MS = 30 * 60 * 1000;
const FILE_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 512;
const FINAL = new Set(['sent', 'fallback', 'unconfirmed']);
const IN_PROGRESS = new Set(['queued', 'processing', 'sending']);
// 运维事件账本与去重/发送记录用**不同的窗口**：失败和去重命中不会因为 10 分钟去重窗口过期就被抹掉，
// 但也不会无限增长（2 小时 / 240 条，超出截断）。
const EVENT_MS = 2 * 60 * 60 * 1000;
const MAX_EVENTS = 240;
const EVENT_STATUS = new Set(['queued', 'processing', 'sending', 'sent', 'fallback', 'unconfirmed', 'failed', 'deduped']);
// 媒体类型白名单（2026-12-08）：运维视图要分清「这次发的是图片、图集、GIF 还是视频」。
// 旧事件（没有这个字段，含从磁盘读出的旧文件）一律按 'video' 处理，保证加法兼容。
const MEDIA_TYPES = new Set(['image', 'gallery', 'video', 'gif']);
const DEFAULT_MEDIA_TYPE = 'video';
// X 图集续发账本：保留 24 小时、每组 200 张，活跃账本不按组数提前淘汰。
const ALBUM_MS = 24 * 60 * 60 * 1000;
const MAX_ALBUM_ITEMS = 200;
// tried 只表示「尝试过、结果未知（进程中断）」：不再重发，避免同一张图发两遍。
const ALBUM_ITEM_STATUS = new Set(['tried', 'sent', 'unconfirmed', 'failed']);
const ALBUM_SCOPE_RE = /^(?:group|private):\d{1,20}(?:\.guest)?$/;

export function biliPartNumber(value) {
  try {
    const url = new URL(value);
    if (!/(^|\.)(?:bilibili\.com|b23\.tv|bili2233\.cn)$/i.test(url.hostname)) return null;
    const part = Number(url.searchParams.getAll('p').at(-1));
    return Number.isSafeInteger(part) && part > 0 ? part : null;
  } catch { return null; }
}

export function videoSourceId(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return ''; }
  if (!['http:', 'https:'].includes(url.protocol)) return '';
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const page = url.pathname.replace(/\/+$/, '');
  const bili = /^(?:\/video)?\/(BV[0-9A-Za-z]{8,12}|av\d+)$/i.exec(page);
  if (bili && /(^|\.)bilibili\.com$/.test(host)) return `bili:${bili[1]}:${biliPartNumber(url) ?? 1}`;
  if (/(^|\.)(?:x|twitter)\.com$/.test(host)) {
    const post = /\/status\/(\d+)(?:\/video\/(\d+))?(?:\/|$)/i.exec(page);
    if (post) return `x:${post[1]}:${post[2] ? Number(post[2]) : 'post'}`;
  }
  if (host === 'video.twimg.com') {
    const media = /^\/(ext_tw_video|amplify_video)\/(\d+)\//.exec(page);
    const gif = /^\/tweet_video\/([\w-]+)\.mp4$/i.exec(page);
    if (media) return `x-media:${media[1]}:${media[2]}`;
    if (gif) return 'x-gif:' + gif[1];
  }
  if (/(^|\.)(?:ies)?douyin\.com$/.test(host)) {
    const post = /\/(?:video|share\/video)\/(\d+)$/.exec(page);
    if (post) return 'douyin:' + post[1];
    const sharedId = [...url.searchParams].find(([name, id]) =>
      ['aweme_id', 'modal_id', 'vid'].includes(name) && /^\d{15,25}$/.test(id));
    if (sharedId) return 'douyin:' + sharedId[1];
  }
  // 只去掉分享跟踪字段，保留分集、媒体位次和其它会改变资源的参数。
  for (const name of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|share_source|spm_id_from|vd_source|share_token|share_app_id)$/i.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  // 持久化只需要比对用的指纹，签名链接与查询参数不必写进账本。
  return 'url:' + crypto.createHash('sha256').update(host + page + url.search).digest('hex');
}

/** OneBot 的回执 ID 可以是零、负数或整数字符串。保留字符串精度。 */
export function confirmedMessageId(receipt) {
  const id = receipt?.message_id;
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
  if (typeof id === 'string' && /^-?\d+$/.test(id)) return id;
  return null;
}

/**
 * 图片发送回执判定（普通图、网图、GIF 原样三条路共用）。
 *
 * sendImageToQQ 在「SDK 超时 / 发送后断链 / 没回执」时返回 null，图片往往已经进群。
 * 所以 null 或没有合法 message_id 一律判「未确认」：调用方别再说「已发送」，
 * QQ 工具也别当成功，只提示先核对消息、别急着重发。
 */
export function imageReceiptStatus(receipt) {
  const mid = confirmedMessageId(receipt);
  if (mid === null) {
    return {
      confirmed: false,
      sendStatus: 'unconfirmed',
      note: '图片已提交，但 QQ 没有回执——先核对群消息，别急着重发（不算发送成功）'
    };
  }
  return { confirmed: true, sendStatus: 'sent', messageId: mid, note: '' };
}

/**
 * 图集里「这一张」的稳定指纹。
 *
 * 【复核修正】只有 X 的图片需要忽略查询串：同一条推文每次抓取可能给出不同尺寸参数
 * （name=orig / large / small），不忽略就会被当成新图重发。
 * 其他站点的查询参数往往有业务含义（分页、图序、授权、尺寸校验），**必须参与指纹**，
 * 否则 a.jpg?page=1 与 a.jpg?page=2 会被误判成同一张。
 */
const TWIMG_HOST_RE = /(?:^|\.)twimg\.com$/i;

const X_PHOTO_KEY = /^pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+$/;

function albumUrlKey(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (!TWIMG_HOST_RE.test(host)) return u.toString();
    const key = host + u.pathname;
    // X 的 /media/ID.jpg 和 /media/ID?format=jpg 表示同一张图。
    const bare = key.replace(/\.(?:jpe?g|png|webp|gif)$/i, '');
    return X_PHOTO_KEY.test(bare) ? bare : key;
  } catch {
    return raw;
  }
}

function albumKeyHash(key) {
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

export function albumUrlHash(url) {
  return albumKeyHash(albumUrlKey(url));
}

// 同一文件在自动回传链路会被 rememberVideoFileSource / prepareVideoDelivery 各算一次哈希；
// 按绝对路径 + size + mtime 缓存，文件改名或内容/大小变化自动失效，避免重复读整文件。
const videoIdCache = new Map();
const VIDEO_ID_CACHE_MAX = 128;

export async function videoFileId(file) {
  const raw = String(file || '');
  let st = null;
  try { st = fs.statSync(raw); } catch {}
  const cacheKey = st && st.isFile() ? `${path.resolve(raw)}|${st.size}|${st.mtimeMs}` : '';
  if (cacheKey && videoIdCache.has(cacheKey)) return videoIdCache.get(cacheKey);
  let id;
  const pipe = getSharedNativePipe();
  if (pipe) {
    try {
      id = 'file:' + await pipe.sha256File(raw);
    } catch (error) {
      reportNativePipeFailure(pipe, error);
    }
  }
  if (!id) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(raw)) hash.update(chunk);
    id = 'file:' + hash.digest('hex');
  }
  if (cacheKey) {
    videoIdCache.set(cacheKey, id);
    if (videoIdCache.size > VIDEO_ID_CACHE_MAX) videoIdCache.delete(videoIdCache.keys().next().value);
  }
  return id;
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
  if (has(['clip:'])) return '视频片段';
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
const FIXED_NOTES = ['QQ 回执未确认', '已发出替代预览', '视频与替代预览均未发出', '发送失败（未重发）'];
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

// 媒体类型只认白名单：字符串或 { mediaType } 选项对象都接，其余（含旧记录缺字段）一律回落 'video'。
function mediaTypeOf(value) {
  const raw = value && typeof value === 'object' ? value.mediaType : value;
  return MEDIA_TYPES.has(raw) ? raw : DEFAULT_MEDIA_TYPE;
}

export function createVideoDeliveryTracker({ file, write, now = Date.now, log = () => {} } = {}) {
  let records = [];
  // 成品队列的恢复窗口更长。只为已提交的任务保留凭据，避免延长同源视频的去重时间。
  let recoveryReceipts = [];
  let sources = [];
  let events = [];
  // 图集续发账本：albums 存「哪组图发过哪几张」，albumNotes 存「哪条说明消息属于哪组图」。
  // 两者都不含原始直链，只留 albumId 与 URL 指纹，和上面 records/events 的脱敏口径一致。
  let albums = [];
  const albumIndex = new Map();
  let albumNotes = [];
  let loaded = false;
  let loadFailed = false;
  const keys = (values) => [...new Set(values.filter((value) => typeof value === 'string' && value))];
  const eventIdOk = (value) => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
  const newEventId = () => crypto.randomBytes(8).toString('hex');
  function keepRecoveryReceipt(row) {
    const at = Number(row?.at);
    if (!FINAL.has(row?.status) || typeof row.key !== 'string' || !/^(?:group|private):\d{1,20}(?:\.guest)?$/.test(row.key)
        || !Array.isArray(row.ids) || !Number.isFinite(at)) return;
    const ids = keys(row.ids).filter(id => id.startsWith('queued-video:') && id.length <= 160).slice(0, 8);
    if (!ids.length) return;
    const existing = recoveryReceipts.findIndex(item => item.key === row.key
      && item.ids.some(id => ids.includes(id)));
    const receipt = { key: row.key, ids, status: row.status, at };
    if (existing >= 0) recoveryReceipts[existing] = receipt;
    else recoveryReceipts.push(receipt);
  }
  function prune() {
    const at = now();
    records = records.filter(row => {
      const age = at - row.at;
      if (!(age < ACTIVE_MS)) return false;
      if (!FINAL.has(row.status) || age < VIDEO_DEDUPE_MS) return true;
      keepRecoveryReceipt(row);
      return false;
    });
    recoveryReceipts = recoveryReceipts.filter(row => at >= row.at && at - row.at < ACTIVE_MS).slice(-MAX_HISTORY);
    sources = sources.filter((row) => at - row.at < FILE_MS).slice(-MAX_HISTORY);
    const activeEventIds = new Set(records.filter(row => IN_PROGRESS.has(row.status) && eventIdOk(row.eventId)).map(row => row.eventId));
    events = events.filter((row) => {
      if (!(at - row.at < EVENT_MS)) return false;
      if (!IN_PROGRESS.has(row.status)) return true;
      // 同一次投递只保留最新状态一条；旧版本没有 eventId 的中间态无法归并，视作过期过渡清掉。
      return eventIdOk(row.eventId) && activeEventIds.has(row.eventId) && at - row.at < ACTIVE_MS;
    }).slice(-MAX_EVENTS);
    albums = albums.filter((row) => row && typeof row.k === 'string' && at - Number(row.at || 0) < ALBUM_MS);
    albumIndex.clear();
    for (const row of albums) if (!albumIndex.has(row.k)) albumIndex.set(row.k, row);
    const liveAlbumKeys = new Set(albums.map(row => row.k));
    albumNotes = albumNotes.filter((row) => row && row.id && liveAlbumKeys.has(row.k)
      && typeof row.k === 'string' && at - Number(row.at || 0) < ALBUM_MS);
  }
  function pushEvent(status, scope, ids, note = '', mediaType = DEFAULT_MEDIA_TYPE, eventId = '') {
    if (!EVENT_STATUS.has(status)) return;
    const id = eventIdOk(eventId) ? eventId : '';
    if (id) events = events.filter((row) => row.eventId !== id);
    events.push({
      at: now(),
      status,
      scope: cleanScope(scope),
      source: sourceKind(ids),
      note: normalizeNote(note),
      mediaType: mediaTypeOf(mediaType),
      ...(id ? { eventId: id } : {}),
    });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  }
  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const lists = ['records', 'events', 'albums', 'sources', 'albumNotes', 'recoveryReceipts'];
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
          lists.some(key => key in saved && !Array.isArray(saved[key]))) {
        throw new Error('发送账本结构无效');
      }
      if (Array.isArray(saved.recoveryReceipts)) {
        for (const row of saved.recoveryReceipts) keepRecoveryReceipt(row);
      }
      const convertedEventIds = new Set();
      records = (Array.isArray(saved.records) ? saved.records : []).filter((row) => row && Array.isArray(row.ids))
        .map((row) => {
          const eventId = eventIdOk(row.eventId) ? row.eventId : newEventId();
          if (row.status === 'sending') {
            convertedEventIds.add(eventId);
            return { ...row, eventId, ids: keys([...row.ids, ...(row.lockIds || [])]), lockIds: [], status: 'unconfirmed' };
          }
          return { ...row, eventId };
        });
      sources = (Array.isArray(saved.sources) ? saved.sources : []).filter((row) => row && Array.isArray(row.ids));
      // 旧文件没有 events 字段；有的话也只接受白名单字段，防止历史数据里混进指纹。
      events = (Array.isArray(saved.events) ? saved.events : [])
        .filter((row) => row && EVENT_STATUS.has(row.status) && Number.isFinite(Number(row.at)))
        .map((row) => {
          const eventId = eventIdOk(row.eventId) ? row.eventId : '';
          const interrupted = eventId && convertedEventIds.has(eventId) && IN_PROGRESS.has(row.status);
          return {
            at: Number(row.at),
            status: interrupted ? 'unconfirmed' : row.status,
            scope: cleanScope(row.scope),
            source: typeof row.source === 'string' ? row.source : '其他来源',
            note: interrupted ? 'QQ 回执未确认' : normalizeNote(row.note),
            // 旧文件没有 mediaType：一律当视频，绝不因为字段缺失就把历史事件丢掉。
            mediaType: mediaTypeOf(row.mediaType),
            ...(eventId ? { eventId } : {}),
          };
        });
      // 图集账本：只接受形状正确的行，旧的 video-delivery.json 没有这两段就是空数组。
      albums = (Array.isArray(saved.albums) ? saved.albums : [])
        .filter((row) => row && typeof row.k === 'string' && /^(?:group|private):\d{1,20}(?:\.guest)?\|/.test(row.k))
        .map((row) => ({
          k: row.k,
          at: Number(row.at) || 0,
          total: Math.max(0, Math.min(200, Math.round(Number(row.total) || 0))),
          items: (Array.isArray(row.items) ? row.items : [])
            .filter((it) => it && typeof it.h === 'string' && ALBUM_ITEM_STATUS.has(it.status))
            .map((it) => ({ h: it.h, status: it.status, at: Number(it.at) || 0 }))
            .slice(-MAX_ALBUM_ITEMS),
        }));
      // 复合键（k + id）保留；负数 message_id 是合法值，只把空 id 丢掉。
      albumNotes = (Array.isArray(saved.albumNotes) ? saved.albumNotes : [])
        .filter((row) => row && row.id !== undefined && row.id !== null && String(row.id) !== '' && typeof row.k === 'string')
        .map((row) => ({ id: String(row.id), k: row.k, at: Number(row.at) || 0 }));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        loadFailed = true;
        log('[video] 读取发送记录失败，停止写回：' + (error.code || error.message));
      }
    }
    prune();
  }
  function save() {
    load();
    if (loadFailed) return false;
    if (!file || !write) return true;
    prune();
    try {
      const persisted = records.filter(row => FINAL.has(row.status) || row.status === 'sending'
        || row.variantId === 'clip-intent'
        || row.ids.some(id => String(id).startsWith('clip-intent:'))).slice(-MAX_HISTORY);
      return write(file, { records: persisted, recoveryReceipts, sources, events, albums, albumNotes }) !== false;
    }
    catch (error) { log('[video] 保存发送记录失败：' + (error.code || error.message)); return false; }
  }
  function lookup(key, ids, own, { format, gifVariant, acceptLegacyGif = false } = {}) {
    load();
    prune();
    return records.find((row) => row !== own && row.key === key
      && (!format || row.status === 'unconfirmed' || !FINAL.has(row.status)
        || (row.format === format && (!gifVariant || row.gifVariant === gifVariant || (acceptLegacyGif && !row.gifVariant))))
      && ids.some((id) => id && (row.ids.includes(id) || (!FINAL.has(row.status) && row.lockIds?.includes(id)))));
  }
  function pendingFor(key, ids = [], own = null) {
    load();
    prune();
    const pending = new Set(['queued', 'processing', 'sending', 'unconfirmed']);
    const identities = new Set(keys(ids));
    return records.filter((row) => row !== own && row.key === key && pending.has(row.status)
      && (!identities.size || [...row.ids, ...(row.lockIds || [])].some((id) => identities.has(id))))
      .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))[0] || null;
  }
  function claimClipIntent(key, sourceId) {
    load();
    prune();
    const source = String(sourceId || '');
    if (!source) return null;
    const sourceRows = records.filter((row) => row.key === key
      && ([...(row.ids || []), ...(row.lockIds || [])].includes(source)));
    const existingIntent = sourceRows.find((row) => row.variantId === 'clip-intent'
      && ['queued', 'processing', 'sending', 'unconfirmed'].includes(row.status));
    if (existingIntent) return { existing: existingIntent };
    const staleIntents = sourceRows.filter((row) => row.variantId === 'clip-intent');
    if (staleIntents.length) records = records.filter((row) => !staleIntents.includes(row));

    // A whole-video upload already sent or awaiting a QQ receipt owns the source.
    // Do not let a later clip intent bypass that completed delivery in claimVariant.
    const deliveredWholeVideo = sourceRows.find((row) => !row.variantId
      && ['sending', 'unconfirmed'].includes(row.status));
    if (deliveredWholeVideo) return { existing: deliveredWholeVideo };

    // A clip already being sent (or with an unknown receipt) must be checked before
    // another range is attempted. A different, confirmed clip range remains allowed.
    const activeClip = sourceRows.find((row) => String(row.variantId || '').startsWith('clip:')
      && ['queued', 'processing', 'sending', 'unconfirmed'].includes(row.status));
    if (activeClip) return { existing: activeClip };

    // An explicit clip request supersedes whole-video work that has not reached the
    // QQ send point. Any still-running downloader will encounter the intent claim
    // when it tries to advance its own record and will stop before sending.
    const superseded = sourceRows.filter((row) => !row.variantId
      && (row.status === 'queued' || row.status === 'processing'));
    if (superseded.length) records = records.filter((row) => !superseded.includes(row));
    const record = {
      key,
      ids: ['clip-intent:' + source],
      lockIds: [source],
      variantId: 'clip-intent',
      status: 'processing',
      eventId: newEventId(),
      at: now(),
    };
    records.push(record);
    pushEvent('processing', key, record.ids, '', 'video', record.eventId);
    save();
    return { record, superseded: superseded.length };
  }
  function claim(key, ids, status, own, mediaType = DEFAULT_MEDIA_TYPE, policy = {}) {
    const variantLocks = own?.variantId ? keys(own.lockIds || []) : [];
    const ownIdentities = (own?.ids || []).filter((id) => !variantLocks.includes(id));
    const identities = keys([...ownIdentities, ...ids]);
    let existing = lookup(key, identities, own, mediaType === 'gif' ? { format: 'gif', ...policy } : undefined);
    if (!existing) {
      const identitySet = new Set(identities);
      existing = records.find((row) => row !== own && row.key === key && !FINAL.has(row.status)
        && (row.lockIds || []).some((id) => identitySet.has(id)));
    }
    if (!existing && variantLocks.length) {
      const lockSet = new Set(variantLocks);
      // Keep different ranges distinct while still serializing active work for the same
      // source and respecting a whole-video send already completed in this session.
      existing = records.find((row) => row !== own && row.key === key && !FINAL.has(row.status)
        && [...row.ids, ...(row.lockIds || [])].some((id) => lockSet.has(id)))
        || records.find((row) => row !== own && row.key === key && FINAL.has(row.status)
          && !row.variantId && row.ids.some((id) => lockSet.has(id)));
    }
    if (existing) {
      // claim 冲突本身就是去重决策。纯查询请走 lookup，那条路径保持零副作用。
      pushEvent('deduped', key, identities, dedupeNote('claim', existing.status), mediaType);
      save();
      return { existing };
    }
    const record = own || { key };
    Object.assign(record, { ids: identities, status, at: now() });
    if (!eventIdOk(record.eventId)) record.eventId = newEventId();
    if (policy.gifVariant) record.gifVariant = policy.gifVariant;
    if (!records.includes(record)) records.push(record);
    pushEvent(status, key, identities, '', mediaType, record.eventId);
    // 记录本身仍按原规则只在 sending 时落盘（去重语义不变）；事件单独落盘，
    // 这样重启后仍能看到「刚排过队/刚处理过」，而不是只剩最终那一两条。
    save();
    return { record };
  }
  /** Claim a distinct media variant while serializing all sends for its source URL. */
  function claimVariant(key, identityIds, lockIds, status, mediaType = DEFAULT_MEDIA_TYPE, own = null) {
    load();
    prune();
    const identities = keys(identityIds);
    const locks = keys(lockIds);
    if (!own) {
      own = records.find((row) => row.key === key && row.variantId === 'clip-intent'
        && (row.lockIds || []).some((id) => locks.includes(id))) || null;
    }
    const mergedIdentities = keys([
      ...(own?.ids || []).filter((id) => !String(id).startsWith('clip-intent:')),
      ...identities,
    ]);
    const mergedLocks = keys([...(own?.lockIds || []), ...locks]);
    const existing = lookup(key, mergedIdentities, own);
    const lockHolder = records.find((row) => row !== own && row.key === key && !FINAL.has(row.status)
      && [...row.ids, ...(row.lockIds || [])].some((id) => locks.includes(id)));
    // A completed ordinary video owns its source URL for the dedupe window. Completed clips
    // retain their own variant identity, so distinct ranges from one source can still be sent.
    const completedSource = own?.variantId === 'clip-intent' ? null
      : records.find((row) => row !== own && row.key === key && FINAL.has(row.status)
        && !row.variantId && row.ids.some((id) => locks.includes(id)));
    const completedClip = identities.find((id) => id.startsWith('clip:'))
      ? records.find((row) => row !== own && row.key === key && FINAL.has(row.status)
        && row.variantId && identities.includes(row.variantId))
      : null;
    // A clip with an unknown QQ receipt still owns its source after restart. Do not let
    // another range through until the operator checks whether the first clip arrived.
    const unconfirmedClipSource = records.find((row) => row !== own && row.key === key
      && row.status === 'unconfirmed' && row.variantId
      && row.ids.some((id) => locks.includes(id)));
    const conflict = existing || lockHolder || completedSource || completedClip || unconfirmedClipSource;
    if (conflict) {
      if (own?.variantId === 'clip-intent') records = records.filter((row) => row !== own);
      pushEvent('deduped', key, keys([...mergedIdentities, ...mergedLocks]), dedupeNote('claim', conflict.status), mediaType);
      save();
      return { existing: conflict };
    }
    const record = own || { key };
    Object.assign(record, {
      ids: mergedIdentities,
      lockIds: mergedLocks,
      variantId: [...identities].reverse().find((id) => id.startsWith('clip:')) || record.variantId || '',
      status,
      at: now(),
    });
    if (!eventIdOk(record.eventId)) record.eventId = newEventId();
    if (!records.includes(record)) records.push(record);
    pushEvent(status, key, record.ids, '', mediaType, record.eventId);
    save();
    return { record };
  }
  function update(record, status, mediaType = DEFAULT_MEDIA_TYPE) {
    if (!record || !EVENT_STATUS.has(status) || FINAL.has(status)) return false;
    load();
    if (!records.includes(record)) return false;
    record.status = status;
    record.at = now();
    pushEvent(status, record.key, record.ids, '', mediaType, record.eventId);
    save();
    return true;
  }
  function setMetadata(record, metadata) {
    if (!record || !metadata || typeof metadata !== 'object') return false;
    load();
    if (!records.includes(record)) return false;
    if (metadata.clipRange && Number.isFinite(Number(metadata.clipRange.startSec))
        && Number.isFinite(Number(metadata.clipRange.seconds))) {
      record.clipRange = {
        startSec: Number(metadata.clipRange.startSec),
        seconds: Number(metadata.clipRange.seconds),
      };
    }
    save();
    return true;
  }
  function finish(record, result, mediaType = DEFAULT_MEDIA_TYPE) {
    load();
    const note = result.status === 'unconfirmed' ? 'QQ 回执未确认'
      : result.status === 'fallback' ? '已发出替代预览'
        : result.status === 'failed' ? '视频与替代预览均未发出'
          : '';
    const scope = record?.key;
    const identities = record?.ids;
    if (FINAL.has(result.status)) {
      record.ids = keys([...record.ids, ...(record.lockIds || [])]);
      record.lockIds = [];
      Object.assign(record, result, { at: now() });
    }
    else records = records.filter((row) => row !== record);
    pushEvent(result.status, scope, identities, note, mediaType, record?.eventId);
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
  /**
   * 运维只读快照：最新在前、有界、脱敏。不含任何指纹/URL/路径/正文/令牌。
   * 可选筛选 mediaType / status / scope：三者都走白名单校验，非法值当没传；
   * counts 始终是全窗口计数（徽标不随筛选跳动）。events 追加 mediaType，旧事件按 video 出。
   */
  function snapshot({ limit = 60, mediaType, mediaTypes, status, scope, scopeQuery = '', inProgress = false,
    countsFiltered = false, includeMediaType = false } = {}) {
    load();
    prune();
    const size = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 60));
    // mediaTypes 是给旧 video-deliveries 路由用的白名单（只回 video/gif 的旧口径）；
    // countsFiltered 让 counts 也只统计筛选后的窗口，避免旧路由把 image/gallery 混进计数。
    const typeSet = new Set();
    if (MEDIA_TYPES.has(mediaType)) typeSet.add(mediaType);
    if (Array.isArray(mediaTypes)) for (const type of mediaTypes) if (MEDIA_TYPES.has(type)) typeSet.add(type);
    const statusFilter = EVENT_STATUS.has(status) ? status : '';
    const scopeText = typeof scope === 'string' ? scope.trim() : '';
    // 只接受经过 cleanScope 口径的会话键（或替换值本身），其余一律忽略。
    const scopeFilter = scopeText === '其他会话' || /^(?:group|private):\d{4,20}(?:\.guest)?$/.test(scopeText) ? scopeText : '';
    let rows = events;
    if (typeSet.size) rows = rows.filter((row) => typeSet.has(mediaTypeOf(row.mediaType)));
    if (statusFilter) rows = rows.filter((row) => row.status === statusFilter);
    if (inProgress) rows = rows.filter((row) => ['queued', 'processing', 'sending'].includes(row.status));
    if (scopeFilter) rows = rows.filter((row) => cleanScope(row.scope) === scopeFilter);
    const partialScope = String(scopeQuery).trim().toLowerCase().slice(0, 32);
    if (partialScope) rows = rows.filter((row) => cleanScope(row.scope).toLowerCase().includes(partialScope));
    const counts = {};
    for (const row of (countsFiltered ? rows : events)) counts[row.status] = (counts[row.status] || 0) + 1;
    const mediaTypeCounts = {};
    if (includeMediaType) {
      for (const row of events) {
        const type = mediaTypeOf(row.mediaType);
        mediaTypeCounts[type] = (mediaTypeCounts[type] || 0) + 1;
      }
    }
    return {
      at: now(),
      retentionMs: EVENT_MS,
      maxEvents: MAX_EVENTS,
      counts,
      ...(includeMediaType ? { windowTotal: events.length, mediaTypeCounts } : {}),
      // 旧字段集合必须默认保持不变（历史回归严格断言每个事件只有 at/note/scope/source/status）。
      // mediaType 仍保存在账本里、筛选也照旧可用，只有显式 includeMediaType:true 时才带出。
      events: rows.slice(-size).reverse().map((row) => {
        const event = {
          at: row.at,
          status: row.status,
          scope: row.scope,
          source: row.source,
          note: normalizeNote(row.note),
        };
        if (includeMediaType) event.mediaType = mediaTypeOf(row.mediaType);
        return event;
      }),
    };
  }
  // 显式提前退出的路径（lookup 命中就直接 return，走不到 claim）用这个补记账；
  // 「攒视频」这类仅查询仍然只调 lookup，不产生任何副作用。
  function recordDedupe(record, ids, reason, mediaType = DEFAULT_MEDIA_TYPE) {
    load();
    if (!record || typeof record !== 'object') return false;
    const identities = keys([...(Array.isArray(record.ids) ? record.ids : []), ...(Array.isArray(ids) ? ids : [])]);
    pushEvent('deduped', record.key, identities, dedupeNote(reason, record.status), mediaType);
    save();
    return true;
  }
  /**
   * 只记账、不决策：给「图片 / 图集 / GIF」这些不走 sendTrackedVideo 的通道补一条事件。
   * 状态或媒体类型不在白名单就什么都不写（返回 false），调用方不必包 try/catch；
   * 这里绝不发送、绝不动去重账本，写盘失败也只影响这条事件。
   */
  function recordMedia({ scope, ids = [], status, mediaType = DEFAULT_MEDIA_TYPE, note = '' } = {}) {
    load();
    if (!EVENT_STATUS.has(status) || !MEDIA_TYPES.has(mediaType)) return false;
    pushEvent(status, scope, Array.isArray(ids) ? ids : [], note, mediaType);
    return save();
  }
  /** 只清展示用事件账本：保留进行中的投递与去重/发送/图集账本，返回清除与保留条数。 */
  function clearEvents() {
    load();
    prune();
    const activeEventIds = new Set(records.filter(row => IN_PROGRESS.has(row.status) && eventIdOk(row.eventId)).map(row => row.eventId));
    const keep = events.filter((row) => IN_PROGRESS.has(row.status) && eventIdOk(row.eventId) && activeEventIds.has(row.eventId));
    const cleared = events.length - keep.length;
    events = keep;
    save();
    return { cleared, kept: keep.length };
  }
  // ── X 图集续发账本（2026-12-07 新增）────────────────────────────────────
  // 线上复现：17:11 群员引用桥接那条「已发 4 张」的说明说「都发」，桥接没续发；
  // 17:40 MCP 再抓一次又从第一张发起，其中一张还缺 QQ 回执。
  // 所以「这组图发过哪几张、哪张没回执、哪张明确失败」必须落盘：
  //   · 续发只补「没试过 / 明确失败」的；
  //   · QQ 回执未确认单独计数、先核对，绝不当成失败重发；
  //   · 说明消息的 messageId 记下来，只有引用**这条自家消息**说「都发」才算同一组，
  //     引用别人的消息或别的图集一律不串。
  function albumRow(scope, albumId) {
    const s = String(scope ?? '');
    const id = String(albumId ?? '');
    if (!ALBUM_SCOPE_RE.test(s) || !id) return null;
    const k = s + '|' + id;
    let row = albumIndex.get(k);
    if (row && now() - row.at >= ALBUM_MS) { prune(); row = albumIndex.get(k); }
    if (!row) { row = { k, at: now(), total: 0, items: [] }; albums.push(row); albumIndex.set(k, row); }
    return row;
  }
  function albumBegin(scope, albumId, { total = 0 } = {}) {
    load();
    prune();
    const row = albumRow(scope, albumId);
    if (!row) return null;
    row.at = now();
    if (Number(total) > 0) row.total = Math.max(0, Math.min(200, Math.round(Number(total))));
    save();
    return { albumId: String(albumId), total: row.total };
  }
  function albumFind(scope, albumId) {
    load();
    const s = String(scope ?? '');
    const id = String(albumId ?? '');
    if (!ALBUM_SCOPE_RE.test(s) || !id) return null;
    const row = albumIndex.get(s + '|' + id);
    return row && now() - row.at < ALBUM_MS ? row : null;
  }
  // 旧账本只保存指纹。再次看到媒体 ID 时，合并同会话、同图集下的旧扩展名记录。
  function albumImageHash(scope, albumId, url) {
    const key = albumUrlKey(url);
    const hash = albumKeyHash(key);
    if (!X_PHOTO_KEY.test(key)) return hash;
    const row = albumFind(scope, albumId);
    if (!row?.items.length) return hash;
    const aliases = new Set([hash]);
    for (const extension of ['jpg', 'jpeg', 'png', 'webp', 'gif']) {
      aliases.add(albumKeyHash(key + '.' + extension));
      aliases.add(albumKeyHash(key + '.' + extension.toUpperCase()));
    }
    const matches = row.items.filter(item => aliases.has(item.h));
    if (!matches.length || (matches.length === 1 && matches[0].h === hash)) return hash;
    const priority = { sent: 3, unconfirmed: 2, tried: 1, failed: 0 };
    const best = matches.reduce((a, b) => priority[a.status] >= priority[b.status] ? a : b);
    row.items = row.items.filter(item => !aliases.has(item.h) || item === best);
    best.h = hash;
    save();
    return hash;
  }

  function albumMark(scope, albumId, hash, status, { save: shouldSave = true } = {}) {
    const h = String(hash ?? '');
    if (!h || !ALBUM_ITEM_STATUS.has(status)) return false;
    load();
    const row = albumRow(scope, albumId);
    if (!row) return false;
    row.at = now();
    const item = row.items.find((x) => x.h === h);
    if (item) { item.status = status; item.at = now(); }
    else row.items.push({ h, status, at: now() });
    if (row.items.length > MAX_ALBUM_ITEMS) row.items = row.items.slice(-MAX_ALBUM_ITEMS);
    if (shouldSave) save();
    return true;
  }
  function albumStatus(scope, albumId, hash) {
    const row = albumFind(scope, albumId);
    return (row?.items || []).find((x) => x.h === String(hash ?? ''))?.status || '';
  }
  /**
   * 这一张还要不要发：没试过（没记录）或**明确失败**才补。
   * tried / unconfirmed / sent 都不再补 —— 缺回执的图重发十有八九就是群里那张重复图。
   */
  function albumWanted(scope, albumId, hash) {
    const status = albumStatus(scope, albumId, hash);
    return !status || status === 'failed';
  }
  function albumSummary(scope, albumId, hashes = []) {
    const row = albumFind(scope, albumId);
    const map = new Map((row?.items || []).map((x) => [x.h, x.status]));
    const counts = { sent: 0, unconfirmed: 0, failed: 0, tried: 0 };
    for (const status of map.values()) counts[status] = (counts[status] || 0) + 1;
    const list = Array.isArray(hashes) ? hashes.map((h) => String(h ?? '')).filter(Boolean) : [];
    const remaining = list.filter((h) => !map.get(h) || map.get(h) === 'failed').length;
    return {
      total: row?.total || 0,
      attempted: map.size,
      sent: counts.sent,
      unconfirmed: counts.unconfirmed,
      failed: counts.failed,
      tried: counts.tried,
      remaining,
    };
  }
  /**
   * 把桥接那条「已发 N 张」说明消息的 id 挂到这组图上。
   *
   * 【复核修正】台账按「会话 + 消息 ID」复合键保存：同一条消息 id 在不同群/不同私聊
   * 是两回事，删旧行必须同时比对 k 和 id，否则会把别的会话的锚点一起抹掉。
   * QQ 的 message_id 可以是负数（-1 之类），这里一律按字符串原样保存。
   */
  function albumNote(scope, albumId, messageId) {
    load();
    const row = albumFind(scope, albumId);
    const id = String(messageId ?? '').trim();
    if (!row || !id) return false;
    // 键 =（会话, 消息 ID）：同一条消息在同一会话里只能指向一组图，
    // 换了图集就覆盖旧映射；不同会话的同号互不影响。
    const scopePrefix = String(scope) + '|';
    albumNotes = albumNotes.filter((x) => !(x.id === id && x.k.startsWith(scopePrefix)));
    albumNotes.push({ id, k: row.k, at: now() });
    save();
    return true;
  }
  /** 引用消息 → 图集 id；只认本会话（同群/同私聊）自己发过的那条说明。 */
  function albumByNote(scope, messageId) {
    load();
    prune();
    const s = String(scope ?? '');
    const id = String(messageId ?? '').trim();
    if (!ALBUM_SCOPE_RE.test(s) || !id) return '';
    const hit = albumNotes.find((x) => x.id === id && x.k.startsWith(s + '|'));
    return hit ? hit.k.slice(s.length + 1) : '';
  }
  return {
    lookup, pendingFor, claimClipIntent, claim, claimVariant, update, setMetadata, finish, release, remember, sourceIds, recordDedupe, recordMedia, clearEvents, snapshot,
    albumBegin, albumImageHash, albumMark, albumStatus, albumWanted, albumSummary, albumNote, albumByNote,
  };
}

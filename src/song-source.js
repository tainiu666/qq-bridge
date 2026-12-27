import crypto from 'node:crypto';
import { resolveFfmpeg } from './ffmpeg-path.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 找歌路径（2026-11-11 重做）
//
// 以前只有一条路：拿歌名去 B 站 bilisearch1 搜，取第一个视频，yt-dlp 抽音频。
// 结果是「B 站 UP 主上传的翻录」——慢速版、伴奏叠人声、直播切片、甚至整活视频
// 都会被当成原曲，再喂给 demucs + seed-vc，唱出来自然不像原唱。
//
// 现在改成：先去真正的音乐平台拿官方音源直链，按「同名正规版优先」的规则筛：
//   1) 网易云  cloudsearch 搜 + song/media/outer/url 外链（免登录）
//   2) QQ音乐  soso 搜 + musicu.fcg vkey（免登录，免费曲给 128k~320k m4a）
//   3) 酷狗    mobilecdn 搜 + trackercdn v2（部分曲目要登录，失败就跳）
//   4) Meting  公共镜像聚合（netease / tencent / kuwo / kugou）
// 每个候选都用 ffmpeg 远程探一次（必须真有音频流、时长对得上），再从可用的里挑码率最高的。
// 全都不成才回退 B 站/YouTube 的 yt-dlp 路线（那一步还在 singing.js 里）。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const FFMPEG = resolveFfmpeg();

// 这些词说明「不是原厂音源」：翻唱、伴奏、Live、各种改编版、切片
// 【2026-11-11 修·P1】英文词必须带词边界。原来裸写 cover|live|demo|acoustic|remix|dj 是子串匹配，
// 把 Alive / Oliver / Discover / Demon / Deliver Me / Cause I'm Alive 这些**正常歌名**全判成坏标题，
// primary 与 secondary 两道过滤都用它 —— 这些歌的官方音源路线整条作废。
// 中文词保持原样（汉字之间不会误伤）。
const BAD_TITLE = /(翻唱|翻自|伴奏|纯音乐|和声|片段|铃声|抖音|快手|现场|演唱会|串烧|合辑|教学|手势舞|慢速|加速|降速|变速|0\.8x|1\.2x|混音|魔改|治愈版|热爱版|重生版|环绕|改编|网友|翻版|童声|女声版|男声版|钢琴版|吉他版|古筝版|八音盒|纯享|高燃|睡前|助眠|白噪音|大叔版|大姐版|搞笑|整活|鬼畜|\bcover\b|\binstrumental\b|\bkaraoke\b|\boff\s*vocal\b|\blive\b|\bdj\b|\bremix\b|\bdemo\b|\bacoustic\b|\b3d\b)/i;

function logTo(onLog, msg) { try { onLog(msg); } catch {} }

async function fetchWithTimeout(url, init = {}, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      ...init,
      redirect: init.redirect || 'follow',
      signal: ctrl.signal,
      headers: { 'user-agent': UA, ...(init.headers || {}) }
    });
  } finally { clearTimeout(timer); }
}

async function getJson(url, init = {}, ms = 15000) {
  const res = await fetchWithTimeout(url, init, ms);
  const text = await res.text();
  const clean = text.replace(/^\uFEFF/, '').trim();
  const m = clean.match(/^[\w$.]+\((.*)\)\s*;?$/s);
  return JSON.parse(m ? m[1] : clean);
}

/**
 * 用 ffmpeg 远程探一次流，拿到时长/码率/编码。
 * 只读容器头，不下载整首。
 * @param {string} url
 * @param {Record<string,string>} headers
 * @returns {Promise<{ok: boolean, duration: number, bitrate: number, codec: string, error: string}>}
 */
export async function probeRemoteAudio(url, headers = {}) {
  return new Promise((resolve) => {
    const hdr = Object.entries(headers).map(([k, v]) => k + ': ' + v).join('\r\n');
    const args = ['-hide_banner'];
    if (hdr) args.push('-headers', hdr + '\r\n');
    args.push('-analyzeduration', '2000000', '-probesize', '2000000', '-i', url, '-t', '1', '-f', 'null', '-');
    const child = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 30000);
    child.stderr.on('data', (b) => { err = (err + String(b)).slice(-4000); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, duration: 0, bitrate: 0, codec: '', error: String(e?.message ?? e) }); });
    child.on('close', () => {
      clearTimeout(timer);
      const dm = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const bm = err.match(/Audio:\s*([\w0-9._-]+)[^\n]*?(\d+)\s*kb\/s/);
      const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(err);
      if (!dm || !hasAudio) {
        const line = (err.match(/(?:Error|error|Invalid|Server returned|404|403)[^\n]*/g) || [err.slice(-200)])[0];
        return resolve({ ok: false, duration: 0, bitrate: 0, codec: '', error: String(line).slice(0, 160) });
      }
      const duration = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
      resolve({ ok: true, duration: Math.round(duration * 10) / 10, bitrate: bm ? Number(bm[2]) : 0, codec: bm ? bm[1] : '', error: '' });
    });
  });
}

function normTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[【\[][^】\]]*[】\]]/g, '')
    .replace(/[\s\-_·・.,，。！!?？'"“”‘’:：/\\]/g, '')
    .replace(/[《》]/g, '');
}

// 一首歌的「歌名」可能是 query 里任意一段（「稻香 周杰伦」和「周杰伦 稻香」都常见）
function queryTokens(query) {
  const toks = String(query).split(/[\s,，、/|]+/).map((s) => s.trim()).filter(Boolean);
  return toks.length ? toks : [String(query)];
}

/**
 * 是否「同名正规版」：标题归一化后等于歌名，且原文里没有翻唱/改编之类的词。
 * 只要库里存在正规版，就绝不用翻版。
 */
function isPrimary(cand, tokens) {
  if (!cand.title) return false;
  if (BAD_TITLE.test(cand.title)) return false;
  const t = normTitle(cand.title);
  return tokens.some((tok) => {
    const n = normTitle(tok);
    if (!n) return false;
    return t === n || t === n + 'version' || t === 'version' + n;
  });
}

/**
 * 标题里必须真的出现歌名（连续子串），光靠几个字重合不算命中。
 * 反例：搜「zzz不存在的歌名qqq」时，纯字符重合会把「世界上不存在的歌」当结果，
 * 然后是 B 站一个 61 分钟的整活视频 —— 唱转拿这种东西跑，纯粹白烧显卡。
 */
function tokenInTitle(cand, tokens) {
  const t = normTitle(cand.title);
  if (!t) return false;
  return tokens.some((tok) => {
    const n = normTitle(tok);
    return n.length >= 2 && t.includes(n);
  });
}

// 原曲点歌只接受完整标题，可在前后附歌手，不能用相似曲或翻唱替代。
export function matchesOriginal(query, cand) {
  if (!cand?.title || cand.fallback || BAD_TITLE.test(cand.title)) return false;
  const normalize = value => normTitle(String(value || '').replace(/[（）()【】]/g, ' '));
  const q = normalize(query), t = normalize(cand.title), a = normalize(cand.artist);
  return !!t && (q === t || (!!a && (q === t + a || q === a + t || q === a + '的' + t)));
}

function artistHit(cand, tokens) {
  const a = normTitle(cand.artist);
  if (!a) return false;
  return tokens.some((tok) => {
    const n = normTitle(tok);
    return n.length >= 2 && (a.includes(n) || n.includes(a));
  });
}

// ---------- 网易云 ----------

async function neteaseSearch(query, { onLog } = {}) {
  const url = 'https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent(query) + '&type=1&limit=10&offset=0';
  const js = await getJson(url, { headers: { referer: 'https://music.163.com/' } }, 15000);
  const songs = js?.result?.songs || [];
  const out = [];
  for (const s of songs) {
    if (!s.id) continue;
    out.push({
      provider: 'netease',
      id: String(s.id),
      title: String(s.name || ''),
      artist: (s.ar || s.artists || []).map((a) => a?.name).filter(Boolean).join('/'),
      album: String(s.al?.name || s.album?.name || ''),
      duration: s.dt ? Math.round(Number(s.dt) / 1000) : 0,
      // 外链播放地址；VIP 曲目会 302 到 404 页，靠 probe 校验兜住
      url: 'https://music.163.com/song/media/outer/url?id=' + s.id + '.mp3',
      headers: { referer: 'https://music.163.com/' }
    });
  }
  if (!out.length) logTo(onLog, '[song] 网易云没搜到');
  return out;
}

// ---------- QQ音乐（官方 vkey） ----------

async function qqSearch(query, { onLog } = {}) {
  const url = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&n=10&w=' + encodeURIComponent(query) + '&cr=1&g_tk=5381&new_json=1&t=0';
  const js = await getJson(url, { headers: { referer: 'https://y.qq.com/' } }, 15000);
  const list = js?.data?.song?.list || [];
  const out = [];
  for (const it of list) {
    const mid = it.mid || it.songmid;
    if (!mid) continue;
    out.push({
      provider: 'qqmusic',
      id: String(mid),
      title: String(it.name || it.title || ''),
      artist: (it.singer || []).map((x) => x?.name).filter(Boolean).join('/'),
      album: String(it.album?.name || ''),
      duration: Number(it.interval) || 0,
      needResolve: true,
      br: 'hq',
      extra: { mid: String(mid), payPlay: it.pay?.pay_play }
    });
  }
  if (!out.length) logTo(onLog, '[song] QQ音乐没搜到');
  return out;
}

async function qqResolveUrl(cand) {
  const mid = cand.extra?.mid || cand.id;
  const guid = String(Math.floor(1e9 + Math.random() * 9e8));
  const body = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' }
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 }
  };
  try {
    const js = await getJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: { 'content-type': 'application/json', referer: 'https://y.qq.com/' },
      body: JSON.stringify(body)
    }, 15000);
    const data = js?.req_0?.data;
    const info = data?.midurlinfo?.[0];
    if (!info?.purl) return null;
    const sip = String((data.sip || [])[0] || 'http://aqqmusic.tc.qq.com/').replace(/^http:/, 'https:');
    return { url: sip + info.purl, headers: {} };
  } catch {
    return null;
  }
}

// ---------- 酷狗 ----------

async function kugouSearch(query, { onLog } = {}) {
  const url = 'http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(query) + '&page=1&pagesize=10';
  const js = await getJson(url, { headers: { referer: 'https://www.kugou.com/' } }, 15000);
  const info = js?.data?.info || [];
  const out = [];
  for (const it of info) {
    if (!it.hash) continue;
    out.push({
      provider: 'kugou',
      id: it.hash,
      title: String(it.songname || ''),
      artist: String(it.singername || ''),
      album: String(it.album_name || ''),
      duration: Number(it.duration) || 0,
      needResolve: true,
      br: it.sqfilesize ? 'flac' : 'hq',
      extra: { hash: it.hash, albumId: it.album_id || '' }
    });
  }
  if (!out.length) logTo(onLog, '[song] 酷狗没搜到');
  return out;
}

async function kugouResolveUrl(cand) {
  const hash = cand.extra?.hash || cand.id;
  const albumId = cand.extra?.albumId || '';
  try {
    const key = crypto.createHash('md5').update(hash + 'kgcloudv2').digest('hex');
    const u = 'https://trackercdn.kugou.com/i/v2/?key=' + key + '&hash=' + hash +
      '&br=' + (cand.br === 'flac' ? 'flac' : 'hq') + '&appid=1005&pid=2&cmd=25&behavior=play' +
      (albumId ? '&album_id=' + albumId : '');
    const js = await getJson(u, { headers: { referer: 'https://www.kugou.com/', 'user-agent': 'Lavf/58.76.100' } }, 15000);
    const list = Array.isArray(js?.url) ? js.url : (js?.url ? [js.url] : []);
    const pick = list.filter(Boolean)[0];
    if (pick) return { url: pick, headers: { referer: 'https://www.kugou.com/' } };
  } catch {}
  try {
    const mid = 'dsh' + Math.random().toString(16).slice(2, 10);
    const u = 'http://www.kugou.com/yy/index.php?r=play/getdata&hash=' + hash + (albumId ? '&album_id=' + albumId : '') + '&mid=' + mid + '&platid=4&_=' + Date.now();
    const js = await getJson(u, { headers: { cookie: 'kg_mid=' + mid + '; kg_dfid=' + mid, referer: 'https://www.kugou.com/' } }, 15000);
    const play = js?.data?.play_url;
    if (play) return { url: play, headers: { referer: 'https://www.kugou.com/' } };
  } catch {}
  return null;
}

// ---------- Meting 公共镜像 ----------

const METING_MIRRORS = [
  (server, q) => 'https://api.i-meto.com/meting/api?server=' + server + '&type=search&id=' + encodeURIComponent(q),
  (server, q) => 'https://api.injahow.cn/meting/?server=' + server + '&type=search&id=' + encodeURIComponent(q)
];

async function metingSearch(query, { onLog } = {}) {
  const out = [];
  const servers = ['netease', 'tencent', 'kuwo', 'kugou'];
  for (const mirror of METING_MIRRORS) {
    for (const server of servers) {
      try {
        const js = await getJson(mirror(server, query), {}, 12000);
        if (!Array.isArray(js)) continue;
        for (const it of js.slice(0, 6)) {
          if (!it?.url) continue;
          out.push({
            provider: 'meting:' + server,
            id: String(it.song_id || it.id || it.url),
            title: String(it.title || ''),
            artist: String(it.author || ''),
            album: '',
            duration: 0,
            url: String(it.url),
            headers: {},
            needResolve: false
          });
        }
      } catch {}
    }
    if (out.length >= 4) break;
  }
  if (!out.length) logTo(onLog, '[song] Meting 镜像没搜到');
  return out;
}

// ---------- 搜索缓存（只缓存「搜到了哪首」，直链每次现解） ----------

function cachePath(root) { return path.join(root, 'state', 'song-cache.json'); }
function readCache(root) { try { return JSON.parse(fs.readFileSync(cachePath(root), 'utf8')); } catch { return {}; } }

function writeCache(root, key, entry) {
  try {
    const all = readCache(root);
    all[key] = { ...entry, at: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > 300) {
      keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0));
      for (const k of keys.slice(0, keys.length - 300)) delete all[k];
    }
    fs.mkdirSync(path.dirname(cachePath(root)), { recursive: true });
    fs.writeFileSync(cachePath(root), JSON.stringify(all, null, 1));
  } catch {}
}

function cacheToCandidate(entry, q) {
  if (!entry?.provider) return null;
  if (entry.provider === 'netease' && entry.id) {
    return {
      provider: 'netease', id: String(entry.id), title: entry.title || q, artist: entry.artist || '',
      album: '', duration: entry.duration || 0,
      url: 'https://music.163.com/song/media/outer/url?id=' + entry.id + '.mp3',
      headers: { referer: 'https://music.163.com/' }
    };
  }
  if (entry.provider === 'qqmusic' && entry.id) {
    return {
      provider: 'qqmusic', id: String(entry.id), title: entry.title || q, artist: entry.artist || '',
      album: '', duration: entry.duration || 0, needResolve: true, br: 'hq',
      extra: { mid: String(entry.id) }
    };
  }
  if (entry.provider === 'kugou' && entry.extra?.hash) {
    return {
      provider: 'kugou', id: entry.extra.hash, title: entry.title || q, artist: entry.artist || '',
      duration: entry.duration || 0, needResolve: true, br: entry.br || 'hq',
      extra: { hash: entry.extra.hash, albumId: entry.extra.albumId || '' }
    };
  }
  return null;
}

/**
 * 把歌名解析成官方音源直链。
 *
 * @param {string} query 歌名，可带歌手（「海底 一支榴莲」比「海底」准得多）
 * @param {{ root?: string, onLog?: (m: string) => void }} options
 * @returns {Promise<null | {url: string, provider: string, title: string, artist: string, duration: number, bitrate: number, kind: 'direct', headers: Record<string,string>, fallback: boolean}>}
 */
export async function resolveSongSource(query, { root = '', onLog = () => {}, _noCache = false, original = false } = {}) {
  const q = String(query || '').replace(/^[《"“]|[》"”]$/g, '').trim();
  if (!q) return null;
  const tokens = queryTokens(q);
  const cacheKey = (original ? 'original:' : '') + q.toLowerCase();

  let candidates = [];
  const cached = (root && !_noCache) ? cacheToCandidate(readCache(root)[cacheKey], q) : null;
  if (cached) {
    logTo(onLog, '[song] 命中搜索缓存：' + cached.provider + ' · ' + cached.title);
    candidates.push(cached);
  }

  if (!candidates.length) {
    const tasks = [
      neteaseSearch(q, { onLog }),
      qqSearch(q, { onLog }),
      kugouSearch(q, { onLog }),
      metingSearch(q, { onLog })
    ];
    const settled = await Promise.all(tasks.map((p) => p.catch((e) => {
      logTo(onLog, '[song] 源搜索失败：' + String(e?.message ?? e).slice(0, 80));
      return [];
    })));
    candidates = settled.flat();
  }
  if (!candidates.length) return null;

  const primary = candidates.filter((c) => original ? matchesOriginal(q, c) : isPrimary(c, tokens));
  // 次要候选只留「标题接近但没被打上坏词」的；伴奏/翻唱/Live/Remix 一律不要——
  // 给 demucs 一首伴奏，分离出来的「人声」是空的，唱出来就是空气。
  const secondary = original ? [] : candidates.filter((c) => !isPrimary(c, tokens)
    && !(c.title && BAD_TITLE.test(c.title))
    && tokenInTitle(c, tokens));
  const rank = (list) => list
    .map((c) => ({ ...c, _artist: artistHit(c, tokens) ? 1 : 0 }))
    .sort((a, b) => b._artist - a._artist || (b.duration > 0) - (a.duration > 0));

  // 先试正规版，全都不给直链才退到翻版（并明确告诉外面这是退而求其次）
  for (const [list, isFallback] of [[rank(primary), false], [rank(secondary), true]]) {
    if (!list.length) continue;
    if (isFallback) logTo(onLog, '[song] 没有可用的正规音源，只能退到近似版本');
    const usable = [];
    for (const cand of list.slice(0, 7)) {
      // 超过 8 分钟的十有八九是串烧/合辑，也不要
      if (cand.duration && cand.duration > 480) {
        logTo(onLog, '[song] ' + cand.provider + ' 是串烧/合辑（' + Math.round(cand.duration / 60) + ' 分钟）：' + cand.title.slice(0, 30) + '，跳过');
        continue;
      }
      // 30 秒试听、8 秒铃声这种「片段单曲」不能当原曲
      if (cand.duration && cand.duration < 60) {
        logTo(onLog, '[song] ' + cand.provider + ' 只是片段（' + cand.duration + 's）：' + cand.title + '，跳过');
        continue;
      }
      let url = cand.url;
      let headers = cand.headers || {};
      if (cand.needResolve) {
        const got = cand.provider === 'qqmusic' ? await qqResolveUrl(cand) : await kugouResolveUrl(cand);
        if (!got) { logTo(onLog, '[song] ' + cand.provider + ' 取不到播放地址：' + cand.title); continue; }
        url = got.url; headers = got.headers;
      }
      if (!url) continue;
      const meta = await probeRemoteAudio(url, headers);
      if (!meta.ok) {
        logTo(onLog, '[song] ' + cand.provider + ' 直链不可用：' + cand.title + '（' + meta.error + '）');
        continue;
      }
      // Meting 那类聚合接口不给标称时长（0），用探测到的时长当准星；太短照样当片段扔掉
      if (!cand.duration && (meta.duration < 60 || meta.duration > 480)) {
        logTo(onLog, '[song] ' + cand.provider + ' 时长不合常理（' + meta.duration + 's）：' + cand.title.slice(0, 30) + '，跳过');
        continue;
      }
      if (cand.duration && Math.abs(meta.duration - cand.duration) > 12) {
        logTo(onLog, '[song] ' + cand.provider + ' 时长对不上（标 ' + cand.duration + 's，实际 ' + meta.duration + 's），跳过');
        continue;
      }
      usable.push({ ...cand, url, headers, duration: meta.duration || cand.duration, bitrate: meta.bitrate || 0, _fallback: isFallback });
      logTo(onLog, '[song] 可用音源 ' + cand.provider + ' · ' + cand.title + ' - ' + cand.artist + '（' + meta.duration + 's / ' + (meta.bitrate || '?') + 'kbps）');
    }
    if (!usable.length) continue;

    // 同曲多源：先排掉片段（<60s），再优先「像正式发行版」的长版本（≥150s），
    // 最后才比码率和歌手匹配度 —— 单比码率会把 30 秒试听捧成第一。
    usable.sort((a, b) => {
      const okA = a.duration >= 60 ? 1 : 0;
      const okB = b.duration >= 60 ? 1 : 0;
      if (okA !== okB) return okB - okA;
      const goodA = a.duration >= 150 ? 1 : 0;
      const goodB = b.duration >= 150 ? 1 : 0;
      if (goodA !== goodB) return goodB - goodA;
      return (b.bitrate || 0) - (a.bitrate || 0) || b._artist - a._artist || b.duration - a.duration;
    });
    const best = usable[0];
    if (root && !isFallback) {
      writeCache(root, cacheKey, {
        provider: best.provider, id: best.id, title: best.title,
        artist: best.artist, duration: best.duration, br: best.br || '',
        extra: best.extra || null
      });
    }
    return {
      url: best.url,
      provider: best.provider,
      title: best.title,
      artist: best.artist,
      album: best.album || '',
      duration: best.duration,
      bitrate: best.bitrate,
      kind: 'direct',
      headers: best.headers || {},
      fallback: isFallback
    };
  }
  // 【2026-11-11 修·P1】缓存只当「优先试」，不能当唯一候选。原来命中缓存就跳过在线搜索，
  // 缓存那条直链失效（下架/VIP/换签名）时直接 return null，四个平台一次都不问 ——
  // 表现为「唱老歌静默退回 B站翻录」。现在缓存候选全废就回退在线重搜一次。
  if (cached) {
    logTo(onLog, '[song] 缓存音源已失效（下架/换签名），回退在线重搜：' + q);
    return resolveSongSource(query, { root, onLog, original, _noCache: true });
  }
  return null;
}

/**
 * 用 ffmpeg 直接把 http(s) 音源拉成 wav（支持 302、需要 referer 的 CDN）。
 * @param {{url: string, headers?: Record<string,string>, out: string, maxSeconds?: number, onLog?: (m: string)=>void}} opts
 */
export function downloadDirectAudio({ url, headers = {}, out, maxSeconds = 0, onLog = () => {} }) {
  return new Promise((resolve, reject) => {
    const hdr = Object.entries(headers).map(([k, v]) => k + ': ' + v).join('\r\n');
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (hdr) args.push('-headers', hdr + '\r\n');
    args.push('-i', url);
    if (maxSeconds > 0) args.push('-t', String(Math.ceil(maxSeconds)));
    args.push('-vn', '-ar', '44100', '-ac', '2', out);
    const child = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 600000);
    child.stderr.on('data', (b) => { err = (err + String(b)).slice(-3000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 20000) return resolve(out);
      reject(new Error('下载音源失败（ffmpeg ' + code + '）：' + err.slice(-300)));
    });
  });
}
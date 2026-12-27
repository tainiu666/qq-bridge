// X 媒体探测/兜底：fxtwitter 公开 API（只读、不登录）+ getxbot 视频兜底
// 2026-11-22：X 账号被冻结后 yt-dlp 匿名抓敏感视频常失败；fx 能给出 mp4 直链。
// 2026-11-29：原来只读 media.videos，图集推文一律被判「没有视频」直接失败。改为统一探 media 按 kind 分流。
// 2026-11-30：fx 偶发 fetch failed / 拖到 4s+，而 getxbot（www.getxbot.com/api/parse）实测 0.3~0.9s 更稳，
//   但 getxbot 只认视频、图集返回空、也没有标题作者。所以：fx 负责判类型与图集/标题，
//   fx 未取得媒体时用 getxbot 补视频直链。来源不可用与已确认无公开媒体保留不同状态。
const FX_BASE = 'https://api.fxtwitter.com/status/';
const GX_BASE = 'https://www.getxbot.com/api/parse';
const VX_BASE = 'https://api.vxtwitter.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function xStatusId(input) {
  const s = String(input || '');
  const m1 = /(?:^|\/\/|\.)(?:x|twitter)\.com\/[^/?#]+\/status\/(\d{8,25})/i.exec(s);
  if (m1) return m1[1];
  const m2 = /\/status\/(\d{8,25})/i.exec(s);
  if (m2) return m2[1];
  const m3 = /^\s*(\d{8,25})\s*$/.exec(s);
  return m3 ? m3[1] : '';
}

export function xVideoNumber(input) {
  return Number(/\/status\/\d+\/video\/(\d+)(?:[/?#]|$)/i.exec(String(input || ''))?.[1]) || 0;
}

export function xVideoType(type, url) {
  return String(type || '').toLowerCase() === 'gif' || /\/tweet_video\/[^/?]+\.mp4(?:\?|$)/i.test(url) ? 'gif' : 'video';
}

/** pbs 小图升原图（name=orig）；非 twimg 原样返回。 */
function toOrig(url) {
  let u = String(url || '');
  if (!/pbs\.twimg\.com/i.test(u)) return u;
  if (/[?&]name=/i.test(u)) return u.replace(/([?&])name=[^&]*/i, '$1name=orig');
  return u + (u.includes('?') ? '&' : '?') + 'name=orig';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 尺寸串 "464x848" → {w,h}；解析不出返回 0。 */
function parseSize(s) {
  const m = /(\d{2,5})\s*[x×]\s*(\d{2,5})/i.exec(String(s || ''));
  return m ? { w: Number(m[1]) || 0, h: Number(m[2]) || 0 } : { w: 0, h: 0 };
}

/**
 * getxbot 视频兜底：只返回视频直链（不含图集/标题）。
 * POST /api/parse {videoId:"https://x.com/i/status/<id>", p:1}
 * → {code:0, data:{"【视频1】":[{size:"464x848",url:"video.twimg.com/...mp4"}, ...]}}
 * 每组取最高清一条，按清晰度降序。
 * @returns {Promise<{ok:boolean, videos?:Array, error?:string}>}
 */
export async function getXVideoViaGetxbot(id, opts = {}) {
  const sid = /^\d{8,25}$/.test(String(id || '')) ? String(id) : xStatusId(id);
  if (!sid) return { ok: false, error: '不是有效的推文 ID' };
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), Math.max(6000, Number(opts.timeoutMs) || 15000));
  try {
    const r = await fetch(GX_BASE, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'user-agent': UA, origin: 'https://www.getxbot.com', referer: 'https://www.getxbot.com/' },
      body: JSON.stringify({ videoId: 'https://x.com/i/status/' + sid, p: 1 })
    });
    if (!r.ok) return { ok: false, error: 'getxbot HTTP ' + r.status };
    const j = await r.json();
    if (!j || Number(j.code) !== 0) return { ok: false, error: 'getxbot code ' + (j && j.code) };
    const data = (j && j.data) || {};
    const videos = [];
    const slots = Object.keys(data).filter((key) => Array.isArray(data[key]));
    const slotNumber = (key) => Number(/(?:视频|video)\s*#?\s*(\d+)/i.exec(key)?.[1]) || 0;
    if (slots.some(slotNumber)) slots.sort((a, b) => (slotNumber(a) || Infinity) - (slotNumber(b) || Infinity));
    for (const key of slots) {
      const arr = Array.isArray(data[key]) ? data[key] : [];
      const variants = [];
      const seen = new Set();
      for (const it of arr) {
        const u = String((it && it.url) || '');
        if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
        if (!/\.mp4(\?|$)/i.test(u) && !/video\/mp4/i.test(String((it && it.content_type) || ''))) continue;
        seen.add(u);
        const sz = parseSize((it && it.size) || u);
        variants.push({ url: u, width: sz.w, height: sz.h, bitrate: num(it && it.bitrate) });
      }
      if (!variants.length) continue;
      variants.sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height));
      const top = variants[0];
      videos.push({ url: top.url, width: top.width, height: top.height, duration: 0, type: xVideoType('', top.url), variants });
    }
    return videos.length ? { ok: true, videos } : { ok: false, error: 'getxbot 没有返回视频' };
  } catch (e) {
    return { ok: false, error: 'getxbot ' + String((e && e.message) || e) };
  } finally {
    clearTimeout(tid);
  }
}

/** 第二个匿名只读备用源。它常能覆盖 fxtwitter 短暂 404，返回结构与 fx 不同。 */
export async function getXMediaViaVx(input, opts = {}) {
  const id = xStatusId(input);
  if (!id) return { ok: false, kind: 'unavailable', error: '不是有效的 X 链接' };
  const user = String(input || '').match(/(?:x|twitter)\.com\/([^/?#]+)\/status\//i)?.[1] || 'i';
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), Math.max(5000, Number(opts.timeoutMs) || 10000));
  try {
    const r = await fetch(VX_BASE + encodeURIComponent(user) + '/status/' + id, {
      signal: ctl.signal, headers: { 'user-agent': UA, accept: 'application/json' }
    });
    if (!r.ok) return { ok: false, kind: 'unavailable', error: 'vxtwitter HTTP ' + r.status };
    const j = await r.json();
    const media = Array.isArray(j?.media_extended) ? j.media_extended : [];
    const videos = [], photos = [];
    for (const item of media) {
      const type = String(item?.type || '').toLowerCase();
      const variants = Array.isArray(item?.variants) ? item.variants : [];
      const candidates = variants.map(v => ({ url: v?.url, width: num(v?.width), height: num(v?.height), bitrate: num(v?.bitrate) }))
        .filter(v => /^https?:\/\//i.test(String(v.url || '')));
      const main = String(item?.url || item?.src || '');
      if (/video|gif/.test(type)) {
        if (/^https?:\/\//i.test(main) && !candidates.some(v => v.url === main)) candidates.push({ url: main, width: num(item?.width), height: num(item?.height), bitrate: 0 });
        candidates.sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height) || b.bitrate - a.bitrate);
        if (candidates[0]) videos.push({ ...candidates[0], type: xVideoType(type, candidates[0].url), duration: num(item?.duration), variants: candidates });
      } else if (/^https?:\/\//i.test(main)) {
        photos.push({ url: toOrig(main), width: num(item?.width), height: num(item?.height) });
      }
    }
    const requested = xVideoNumber(input);
    if (requested) return { ok: false, kind: 'unavailable', id, videos: [], photos: [], error: '备用源不支持指定视频位次' };
    const text = String(j?.text || j?.tweet?.text || '').replace(/\s+/g, ' ').slice(0, 200);
    const author = String(
      j?.user_screen_name || j?.user?.screen_name || j?.user?.screenName
      || j?.author?.screen_name || j?.author?.screenName || ''
    ).trim().replace(/^@+/, '');
    const kind = videos.length ? (photos.length ? 'mixed' : 'video') : photos.length ? 'photos' : 'unavailable';
    return { ok: Boolean(videos.length || photos.length), kind, id, videos, photos, title: text, author, source: 'vxtwitter', error: kind === 'unavailable' ? 'vxtwitter 没有返回媒体' : '' };
  } catch (e) { return { ok: false, kind: 'unavailable', error: 'vxtwitter ' + String(e?.message || e) }; }
  finally { clearTimeout(tid); }
}

/**
 * 探一条推文的媒体构成（fx 判类型，必要时 getxbot 补视频）。
 * kind 区分 video、photos、mixed、none（无公开媒体）和 unavailable（取流状态未知）。
 */
export async function getXMediaViaFx(input, opts = {}) {
  const id = xStatusId(input);
  if (!id) return { ok: false, kind: 'none', id: '', videos: [], photos: [], title: '', author: '', error: '不是 X 推文链接' };
  const requested = xVideoNumber(input);
  let base = null;
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), Math.max(5000, Number(opts.timeoutMs) || 15000));
  try {
    const r = await fetch(FX_BASE + id, {
      signal: ctl.signal,
      headers: { 'user-agent': UA, accept: 'application/json' }
    });
    if (!r.ok) {
      base = { ok: false, kind: 'unavailable', id, videos: [], photos: [], title: '', author: '', error: 'fx HTTP ' + r.status };
    } else {
      const j = await r.json();
      const tweet = j?.tweet;
      if (!tweet || typeof tweet !== 'object') throw new Error('fx 未返回推文');
      const media = tweet.media || {};
      const all = Array.isArray(media.all) ? media.all : [];
      const rawVideos = (Array.isArray(media.videos) && media.videos.length)
        ? media.videos
        : all.filter((m) => /video|gif/i.test(String((m && m.type) || '')));
      const rawPhotos = (Array.isArray(media.photos) && media.photos.length)
        ? media.photos
        : all.filter((m) => /photo/i.test(String((m && m.type) || '')));
      // X 的 /video/N 按原帖媒体位置编号，前面的照片同样占位。
      const indexed = requested && all.length ? all[requested - 1] : null;
      const noVideoAtSlot = requested && all.length && (!indexed || /photo/i.test(String(indexed.type || '')));
      const selected = !requested ? rawVideos
        : indexed && /video|gif/i.test(String(indexed.type || ''))
          ? [rawVideos.find((v) => v === indexed || (indexed.url && v?.url === indexed.url)) || indexed]
        : !all.length && !rawPhotos.length ? rawVideos.slice(requested - 1, requested) : [];
      const videos = selected
        .map((v) => {
          const rawVariants = Array.isArray(v && v.variants) ? v.variants : [];
          const variants = [];
          const seen = new Set();
          for (const x of rawVariants) {
            const u = String((x && x.url) || '');
            if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
            if (!/\.mp4(\?|$)/i.test(u) && !/video\/mp4/i.test(String((x && x.content_type) || ''))) continue;
            seen.add(u);
            const sz = parseSize(u);
            variants.push({ url: u, width: sz.w, height: sz.h, bitrate: num(x && x.bitrate) });
          }
          const mainUrl = String((v && v.url) || '');
          if (/^https?:\/\//i.test(mainUrl) && !seen.has(mainUrl)) {
            const sz = parseSize(mainUrl);
            variants.push({ url: mainUrl, width: sz.w || num(v && v.width), height: sz.h || num(v && v.height), bitrate: 0 });
          }
          variants.sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height));
          const top = variants[0] || { url: mainUrl, width: num(v && v.width), height: num(v && v.height) };
          // 【2026-12-04】X 的「GIF」在 fxtwitter 里 type='gif'，但下发的是 tweet_video/*.mp4（常只有几帧、0.x 秒）。
          // 把 type 透传出去，让桥接按动图处理，别当成正常视频发成 0 秒废片。
          return { url: top.url, width: top.width || num(v && v.width), height: top.height || num(v && v.height), duration: num(v && v.duration), type: xVideoType(v?.type, top.url), variants };
        })
        .filter((v) => /^https?:\/\//i.test(v.url));
      const photos = (requested ? [] : rawPhotos)
        .map((p) => ({ url: toOrig(p && p.url), width: num(p && p.width), height: num(p && p.height) }))
        .filter((p) => /^https?:\/\//i.test(p.url));
      const text = String(tweet.text || tweet.raw_text?.text || '').replace(/\s+/g, ' ').slice(0, 200);
      const kind = videos.length ? (photos.length ? 'mixed' : 'video') : photos.length ? 'photos'
        : noVideoAtSlot ? 'none' : requested || rawVideos.length ? 'unavailable' : 'none';
      base = {
        ok: Boolean(videos.length || photos.length),
        kind,
        id,
        videos,
        photos,
        title: text,
        author: String((tweet.author && (tweet.author.screen_name || tweet.author.screenName || tweet.author.name)) || '').trim().replace(/^@+/, ''),
        source: 'fxtwitter',
        error: kind === 'unavailable' ? 'fx 没有返回目标视频的直链'
          : kind === 'none' ? (requested ? '链接指定的媒体位置没有视频' : '这条推文没有公开媒体') : ''
      };
    }
  } catch (e) {
    base = { ok: false, kind: 'unavailable', id, videos: [], photos: [], title: '', author: '', error: String((e && e.message) || e) };
  } finally {
    clearTimeout(tid);
  }
  if (base.error === 'fx HTTP 429') return base;
  // 图集或已有视频直接返回，其余交给 getxbot 补一次。
  // getxbot 只列视频，无法证明某项是原帖第 N 个媒体。
  if (!requested && (base.kind === 'none' || base.kind === 'unavailable')) {
    const gx = await getXVideoViaGetxbot(id, { timeoutMs: Number(opts.getxbotTimeoutMs) || 15000 });
    if (gx.ok && gx.videos && gx.videos.length) {
      let title = String(base.title || '').trim();
      let author = String(base.author || '').trim();
      // getxbot 只给视频直链，不带标题/作者；fx 抓不到元数据时从备用源补一次，别让信息条空着或标错。
      if ((!title || !author) && opts.alternateSources !== false) {
        const vx = await getXMediaViaVx(input, { timeoutMs: Number(opts.vxTimeoutMs) || 10000 });
        if (!title && vx?.title) title = String(vx.title).trim();
        if (!author && vx?.author) author = String(vx.author).trim();
      }
      return { ...base, ok: true, kind: 'video', videos: gx.videos, title, author, error: '', source: 'getxbot' };
    }
    if (gx.error && base.error) base.error = base.error + '；' + gx.error;
    if (gx.error === 'getxbot HTTP 429') return base;
    if (opts.alternateSources !== false) {
      const vx = await getXMediaViaVx(input, { timeoutMs: Number(opts.vxTimeoutMs) || 10000 });
      if (vx.ok) return vx;
      if (vx.error && base.error) base.error = base.error + '；' + vx.error;
    }
  }
  return base;
}

/** 老接口：只关心视频时用它（内部走 getXMediaViaFx，行为对老调用方兼容）。 */
export async function getXVideoViaFx(input, opts = {}) {
  const m = await getXMediaViaFx(input, opts);
  if (!m.videos.length) {
    return { ok: false, kind: m.kind, error: m.kind === 'photos' ? '该推文没有视频（是图集/纯图）' : String(m.error || '没有取到 X 视频') };
  }
  const video = m.videos[0];
  return { ok: true, url: video.url, video, urls: m.videos.map((v) => v.url), id: m.id, title: m.title, author: m.author };
}

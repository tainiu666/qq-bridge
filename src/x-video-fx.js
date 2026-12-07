// X 媒体探测/兜底：fxtwitter 公开 API（只读、不登录）+ getxbot 视频兜底
// 2026-11-22：X 账号被冻结后 yt-dlp 匿名抓敏感视频常失败；fx 能给出 mp4 直链。
// 2026-11-29：原来只读 media.videos，图集推文一律被判「没有视频」直接失败。改为统一探 media 按 kind 分流。
// 2026-11-30：fx 偶发 fetch failed / 拖到 4s+，而 getxbot（www.getxbot.com/api/parse）实测 0.3~0.9s 更稳，
//   但 getxbot 只认视频、图集返回空、也没有标题作者。所以：fx 负责判类型与图集/标题，
//   一旦 fx 判成 none（网络失败或没有媒体），再用 getxbot 补视频直链。两边都是纯 JSON、不开浏览器。
const FX_BASE = 'https://api.fxtwitter.com/status/';
const GX_BASE = 'https://www.getxbot.com/api/parse';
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
    for (const key of Object.keys(data)) {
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
      videos.push({ url: top.url, width: top.width, height: top.height, duration: 0, type: 'video', variants });
    }
    videos.sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height));
    return videos.length ? { ok: true, videos } : { ok: false, error: 'getxbot 没有返回视频' };
  } catch (e) {
    return { ok: false, error: 'getxbot ' + String((e && e.message) || e) };
  } finally {
    clearTimeout(tid);
  }
}

/**
 * 探一条推文的媒体构成（fx 判类型，必要时 getxbot 补视频）。
 * 返回 { ok, kind:'video'|'photos'|'mixed'|'none', id, videos[], photos[], title, author, source, error }
 */
export async function getXMediaViaFx(input, opts = {}) {
  const id = xStatusId(input);
  if (!id) return { ok: false, kind: 'none', id: '', videos: [], photos: [], title: '', author: '', error: '不是 X 推文链接' };
  let base = null;
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), Math.max(5000, Number(opts.timeoutMs) || 15000));
  try {
    const r = await fetch(FX_BASE + id, {
      signal: ctl.signal,
      headers: { 'user-agent': UA, accept: 'application/json' }
    });
    if (!r.ok) {
      base = { ok: false, kind: 'none', id, videos: [], photos: [], title: '', author: '', error: 'fx HTTP ' + r.status };
    } else {
      const j = await r.json();
      const tweet = (j && j.tweet) || {};
      const media = tweet.media || {};
      const all = Array.isArray(media.all) ? media.all : [];
      const rawVideos = (Array.isArray(media.videos) && media.videos.length)
        ? media.videos
        : all.filter((m) => /video|gif/i.test(String((m && m.type) || '')));
      const rawPhotos = (Array.isArray(media.photos) && media.photos.length)
        ? media.photos
        : all.filter((m) => /photo/i.test(String((m && m.type) || '')));
      const videos = rawVideos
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
          return { url: top.url, width: top.width || num(v && v.width), height: top.height || num(v && v.height), duration: num(v && v.duration), type: String((v && v.type) || 'video').toLowerCase(), variants };
        })
        .filter((v) => /^https?:\/\//i.test(v.url))
        .sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height));
      const photos = rawPhotos
        .map((p) => ({ url: toOrig(p && p.url), width: num(p && p.width), height: num(p && p.height) }))
        .filter((p) => /^https?:\/\//i.test(p.url));
      const text = String(tweet.text || '').replace(/\s+/g, ' ').slice(0, 200);
      const kind = videos.length ? (photos.length ? 'mixed' : 'video') : (photos.length ? 'photos' : 'none');
      base = {
        ok: kind !== 'none',
        kind,
        id,
        videos,
        photos,
        title: text,
        author: String((tweet.author && tweet.author.screen_name) || ''),
        source: 'fxtwitter',
        error: kind === 'none' ? '这条推文没有媒体（纯文字/已删/受限）' : ''
      };
    }
  } catch (e) {
    base = { ok: false, kind: 'none', id, videos: [], photos: [], title: '', author: '', error: String((e && e.message) || e) };
  } finally {
    clearTimeout(tid);
  }
  // fx 判成 none（网络抖动 / 无媒体）→ getxbot 补视频；图集/已有视频不打扰它。
  if (base.kind === 'none') {
    const gx = await getXVideoViaGetxbot(id, { timeoutMs: Number(opts.getxbotTimeoutMs) || 15000 });
    if (gx.ok && gx.videos && gx.videos.length) {
      return { ...base, ok: true, kind: 'video', videos: gx.videos, error: '', source: 'getxbot' };
    }
    if (gx.error && base.error) base.error = base.error + '；' + gx.error;
  }
  return base;
}

/** 老接口：只关心视频时用它（内部走 getXMediaViaFx，行为对老调用方兼容）。 */
export async function getXVideoViaFx(input, opts = {}) {
  const m = await getXMediaViaFx(input, opts);
  if (!m.videos.length) {
    return { ok: false, error: m.kind === 'photos' ? '该推文没有视频（是图集/纯图）' : String(m.error || '该推文没有视频（图集/纯图/已删）') };
  }
  return { ok: true, url: m.videos[0].url, urls: m.videos.map((v) => v.url), id: m.id, title: m.title, author: m.author };
}

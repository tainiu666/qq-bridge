import fs from 'node:fs';
import path from 'node:path';
import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { normalizeImageForModel } from '../media-normalize.js';
import { stageRemoteVideo, stageLocalVideo, stageBase64Video, videoToFrameGrid, VIDEO_DEFAULTS } from '../video-frames.js';
import { looksLikeImageBuffer } from '../safe-fetch.js';

// One cache per bridge. Inject all network operations so offline callers use their own fixtures.
export function createOneBotInput({ cfg, bot, log, fetch, safeFetchBuffer, safeFetchRawToFile }) {
  // ── 图片/表情字节解析（供一代自动内联与二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常见图片宽高（PNG/JPEG/GIF；WebP 暂不解析返回 null）。
  // 用于限制“图片炸弹”的解码像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 纯 base64（允许少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒体上限（config.json 可调，但必须收敛到安全区间）：
  //   maxBytes  —— 单条消息里图片/表情的总字节上限。8MB 能覆盖绝大多数动图表情；
  //                太大会让 base64 常驻内存（×1.33）并拖慢 DSH 上传。
  //   maxPixels —— 单张图解码像素上限（防图片炸弹），与 DSH 的 64MP 默认一致。
  //   maxCount  —— 单条消息最多处理几张（防止一次 @ 带 20 张图把模型上下文撑爆）。
  const maxMediaBytesLimit = (() => {
    const n = Number(cfg.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 8 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfg.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MAX_MEDIA_BYTES = maxMediaBytesLimit; // 单条消息图片总字节上限
  // 媒体抓取的端口白名单：只允许常规 Web 端口（与 web-search 的 web_fetch 对齐）。
  //
  // SSRF 判定只看「地址是不是内网」，不看端口 —— 一个**公网可达**的非常规端口
  // （某内网服务通过端口映射暴露在 8081/9200 之类）在地址判定看来是合法的，
  // 于是能被拿来探测。端口白名单把"能抓什么"收窄到常规 Web 端口，与地址判定互补。
  const MEDIA_FETCH_ALLOW_PORTS = [80, 443, 8080, 8443];
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfg.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })(); // 单张图片像素上限，防止“图片炸弹”解码拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  // ── 喂给模型的那一份：体积与动图形态归一化 ────────────────────────────────
  //
  // 为什么必须在这里动手（而不是"让 DSH 自己处理"）：
  //   ① DSH 的 MCP 图片入口用正则校验 base64，实测量级 ≥4,474,880 字符（原始字节 ≥3.20 MiB）
  //      必抛 RangeError: Maximum call stack size exceeded，工具结果被降级成
  //      `[image unavailable: image/gif; Maximum call stack size exceeded; …]` —— 模型只看到一行错误。
  //      而下面的 MAX_MEDIA_BYTES 是**抓取**上限（默认 8 MiB），故意留着不动：
  //      得先把大图抓下来，才有机会压小它。
  //   ② DSH 对 image/gif 一律归一化成单帧，模型永远只看第一帧，且不知道那是动图。
  //      动图在桥接侧抽帧拼图后，信息量反而更高（实测 4.83MB/200 帧 → 92KB/269ms）。
  //
  // 上限默认值见 media-normalize.js 的 MEDIA_DEFAULTS；config.json 的 socialV2.media 可覆盖。
  // ⚠️ 只用于**喂模型**的出口。collectStickerV2 走 fetchOneBotImage 的原始字节，不能经过这里，
  //    否则收藏下来的表情会变成拼图/降采样版本。
  const modelMediaLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.normalize !== false,
      maxModelBytes: m.maxModelBytes,
      maxLongEdge: m.maxLongEdge,
      gifFrames: m.gifFrames,
      gifTile: m.gifTile,
      timeoutMs: m.normalizeTimeoutMs,
      ffmpegPath: resolveMediaFfmpegPath(cfg)
    };
  })();

  // 视频抽帧（QQ 视频 → N 帧拼图给视觉模型）：参数同样走 config.json 的 socialV2.media。
  const videoLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.videoEnabled !== false,
      maxBytes: m.videoMaxBytes ?? VIDEO_DEFAULTS.maxBytes,
      maxSeconds: m.videoMaxSeconds ?? VIDEO_DEFAULTS.maxSeconds,
      frames: m.videoFrames ?? VIDEO_DEFAULTS.frames,
      cols: m.videoCols ?? VIDEO_DEFAULTS.cols,
      rows: m.videoRows ?? VIDEO_DEFAULTS.rows,
      tileWidth: m.videoTileWidth ?? VIDEO_DEFAULTS.tileWidth,
      // 抽帧临时目录：默认由 video-frames.js 自己挑 state/media-tmp，配置里可显式指定。
      tmpDir: m.videoTmpDir || null,
      ffmpegPath: resolveMediaFfmpegPath(cfg)
    };
  })();

  /**
   * 把一张已抓到的图片整理成模型可安全消费的形态。
   * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string}>}
   *          ok=false 表示"压不到可用体积"——调用方必须把它变成一句可读的失败原因，
   *          绝不发注定被 DSH 丢掉的字节（那样模型只会看到看不懂的英文错误）。
   */
  async function toModelMedia(buffer, mimeType, label = '图片') {
    const out = await normalizeImageForModel(buffer, mimeType, { ...modelMediaLimits, label });
    if (!out.ok) {
      log(`[media] ${label} 不提供：${out.error}`);
      return out;
    }
    if (out.note) log(`[media] ${label}: ${out.note}`);
    return out;
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // OneBot 图片 file 字段只应接受简单缓存文件名；拒绝路径、URL、盘符、协议前缀等，
  // 防止把任意本地路径/内网 URL 交给网关 get_image 造成 SSRF/任意文件读取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出来（实测形态：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前两位>/<id>/raw300.gif）。
  // 市场表情不在网关缓存里（get_image 返回 image not found in cache），url 又可能缺失，
  // 这条兜底能救回这一类；只接受纯十六进制 id，绝不把任意字符串拼进 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些网关不带 emoji_id，但 file 名里就嵌着它（实测 "f9-<32 位 hex>.gif"）。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    return match ? match[1] : '';
  }

  /** 校验一张图片字节：格式、大小（调用方已限）、像素上限；不通过返回 null。 */
  /**
   * 视频文件头：MP4/MOV 的 `ftyp`（offset 4）与 WebM/MKV 的 EBML（1A 45 DF A3）。
   *
   * 【2026-12-07 加·走错通道】线上有人把 66.7MB 的 MP4 交给图片通道，旧实现只按扩展名判、
   * 不是 state 下的一律套 12MB 图限，回一句「文件过大（66.7MB，上限 12MB）」——
   * 既没说这是视频，也没告诉人该用哪条通道。现在按内容认视频，直接分流到视频/GIF 通道。
   */
  // 【2026-12-07 复核】ftyp 不是视频专属：AVIF/HEIF 图片同样是 ftyp 容器。
  // 不排除它们就会把一张 AVIF 当 MP4 塞进视频通道（必失败），或者反过来把视频当图片。
  const FTYP_IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1', 'heif']);

  function looksLikeVideoBuffer(buf) {
    if (!buf || buf.length < 12) return false;
    if (buf.toString('ascii', 4, 8) === 'ftyp') {
      const brand = buf.toString('ascii', 8, 12).trim().toLowerCase();
      return !FTYP_IMAGE_BRANDS.has(brand);
    }
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }

  /** ftyp 容器如果是图片（AVIF/HEIF），返回品牌名；否则空串。 */
  function ftypImageBrand(buf) {
    if (!buf || buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return '';
    const brand = buf.toString('ascii', 8, 12).trim().toLowerCase();
    return FTYP_IMAGE_BRANDS.has(brand) ? brand : '';
  }

  function readHeadBytes(file, n = 16) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(n);
        const read = fs.readSync(fd, buf, 0, n, 0);
        return buf.subarray(0, read);
      } finally { fs.closeSync(fd); }
    } catch { return Buffer.alloc(0); }
  }

  /** 只读文件头 16 字节判视频，别为了一次判断把 66MB 读进内存。 */
  function sniffFileIsVideo(file) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(16);
        const read = fs.readSync(fd, buf, 0, 16, 0);
        return looksLikeVideoBuffer(buf.subarray(0, read));
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  }

  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  // Reuse recent image bytes between viewing, saving, and source lookup.
  const mediaBytesCache = new Map();
  const MEDIA_BYTES_TTL_MS = 5 * 60e3;
  const MEDIA_BYTES_MAX_ENTRIES = 6;
  function rememberMediaBytes(file, value) {
    const key = String(file ?? '');
    if (!key || !value?.buffer || value.buffer.length > MAX_MEDIA_BYTES) return;
    mediaBytesCache.delete(key);
    mediaBytesCache.set(key, { at: Date.now(), buffer: value.buffer, mimeType: value.mimeType });
    while (mediaBytesCache.size > MEDIA_BYTES_MAX_ENTRIES) {
      const oldest = mediaBytesCache.keys().next();
      if (oldest.done) break;
      mediaBytesCache.delete(oldest.value);
    }
  }
  function recallMediaBytes(file) {
    const key = String(file ?? '');
    if (!key) return null;
    const hit = mediaBytesCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > MEDIA_BYTES_TTL_MS) {
      mediaBytesCache.delete(key);
      return null;
    }
    return { buffer: hit.buffer, mimeType: hit.mimeType };
  }

  async function fetchOneBotImage(media) {
    // 表情包（市场/收藏表情）优先走 CDN：get_image 对市场表情必然失败
    // （SnowLuma 缓存里没有该文件），先试 URL 能省一次失败往返，也更可靠。
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    // 命中缓存就别再去网关：字节已经校验过（acceptImageBuffer / 像素上限都过了）。
    const cachedBytes = recallMediaBytes(media.file);
    if (cachedBytes) return cachedBytes;
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全缓存文件名时才允许交给网关（防任意路径/内网 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估计 base64 解码后大小，超限直接拒绝，避免超大字符串撑爆内存
          if (base64.length * 3 / 4 <= MAX_MEDIA_BYTES) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > MAX_MEDIA_BYTES) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) {
      rememberMediaBytes(media.file, result);
      return result;
    }
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  /**
   * 取 QQ 视频原始字节：优先段里的 http url，其次走 OneBot HTTP 的 get_file。
   * 不做图片校验（视频交给 ffmpeg 解码）；超过 videoLimits.maxBytes 直接拒绝。
   */
  async function fetchOneBotVideo(media) {
    const failures = [];

    const directUrl = String(media.url ?? '').trim();
    if (/^https?:\/\//i.test(directUrl)) {
      try {
        return await stageRemoteVideo(directUrl, videoLimits, safeFetchRawToFile);
      } catch (error) {
        failures.push(`url: ${error?.message ?? error}`);
      }
    }
    const base = String(cfg.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = String(cfg.snowluma?.accessToken ?? '');
    const fileRef = String(media.file ?? '').trim();
    if (fileRef) {
      try {
        const res = await fetch(`${base}/get_file`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ file: fileRef, file_id: fileRef }),
          signal: AbortSignal.timeout(15000)
        });
        const j = await res.json().catch(() => null);
        const data = j?.data ?? {};
        if (data.base64) {
          try { return await stageBase64Video(data.base64, videoLimits); }
          catch (error) { failures.push('base64: ' + error.message); }
        }
        if (data.url) {
          return await stageRemoteVideo(String(data.url), videoLimits, safeFetchRawToFile);
        }
        if (typeof data.file === 'string' && data.file && isSafeLocalMediaPath(data.file)) {
          const local = await fs.promises.realpath(data.file);
          if (isSafeLocalMediaPath(local)) {
            return await stageLocalVideo(local, videoLimits);
          }
        }
        failures.push(`get_file 没有可用地址（retcode=${j?.retcode ?? '?'}）`);
      } catch (error) {
        failures.push(`get_file: ${error?.message ?? error}`);
      }
    }
    throw new Error(failures.length ? failures.slice(0, 2).join(' | ') : '视频没有可下载的地址');
  }

  /** 视频 → 模型可消费的帧拼图。返回 { buffer, mimeType, note } 或 { error }。 */
  async function videoMediaPart(media) {
    const label = String(media?.file || media?.url || '').slice(0, 80);
    let fetched;
    try {
      fetched = await fetchOneBotVideo(media);
    } catch (error) {
      // 失败必须留痕：原来这里是静默的，线上只能听到她一句「视频看不到」，
      // 既分不清下载失败还是 ffmpeg 失败，也不知道试过哪些地址、卡在哪个目录。
      log(`[media] 视频下载失败 ${label}：${error?.message ?? error}`);
      return { error: `视频下载失败：${error?.message ?? error}` };
    }
    const mb = ((fetched.bytes ?? fetched.buffer?.length ?? 0) / 1048576).toFixed(1);
    let grid;
    try {
      grid = fetched.grid ? await fetched.grid() : await videoToFrameGrid(fetched.buffer, {
        ...videoLimits, mimeType: fetched.mimeType || 'video/mp4', file: media.file
      });
    } finally {
      if (fetched.cleanup) await fetched.cleanup().catch(error => log('[media] 临时视频清理失败', error.code));
    }
    if (!grid.ok) {
      log(`[media] 视频抽帧失败 ${label}（${mb}MB）：${grid.error}`);
      return { error: `视频抽帧失败：${grid.error}` };
    }
    log(`[media] 视频抽帧成功 ${label}（${mb}MB）：${grid.note}`);
    return { buffer: grid.buffer, mimeType: grid.mimeType, note: grid.note };
  }

  return {
    mimeFromBuffer, mimeFromUrl, getImageDimensions, MAX_MEDIA_COUNT, MAX_MEDIA_BYTES,
    MEDIA_FETCH_ALLOW_PORTS, MAX_MEDIA_PIXELS, MAX_MEDIA_STORE_PER_KEY, videoLimits,
    toModelMedia, emojiCdnCandidates, looksLikeVideoBuffer, ftypImageBrand, readHeadBytes,
    acceptImageBuffer, fetchOneBotImage, videoMediaPart
  };
}

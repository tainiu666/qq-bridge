/**
 * [voice:…] / [语音:…] / [sing:…] 标记解析（2026-12-08 从 bridge.js 抽出）。
 *
 * 为什么抽成纯函数：这些标记是「她能不能开口」的唯一入口，却原来深埋在
 * bridge.js 两万行的闭包里，没有任何单测能碰到它 —— 改错一个正则，后果就是
 * 「语音标记原样出现在群聊气泡里」。现在它只依赖入参，测试直接喂样例即可。
 *
 * 语法：
 *   [voice:要说的话]            普通
 *   [语音:要说的话]              中文别名
 *   [voice:sweet:要说的话]       指定音色档（daily/sweet/spicy/explain/coax/sad/angry/sleepy/excited/whisper）
 *   [voice:ja:要说的话]          指定语种（zh/ja/en）
 *   [voice:sweet:ja:要说的话]    参数可叠加，顺序不限
 *   [play:歌名 歌手] / [点歌:歌名] 原曲播放
 *   [sing:歌名或链接]            唱歌（走单独的串行队列）
 */
export const VOICE_MARK_PROFILES = ['daily', 'sweet', 'spicy', 'explain', 'coax', 'sad', 'angry', 'sleepy', 'excited', 'whisper'];
export const VOICE_MARK_LANGS = ['zh', 'ja', 'en'];
export const VOICE_MARK_MAX_CHARS = 200;
export const VOICE_MARK_MAX_TEXTS = 2;

/**
 * 解析一条出站正文里的全部语音/唱歌标记。
 * @param {string} text 原始正文
 * @returns {{text:string, texts:Array<{text:string,profile?:string,lang?:string}>, songs:Array<string|{original:true,query:string}>, degraded:number}}
 */
export function parseVoiceMarkers(text, options = {}) {
  const src = String(text ?? '');
  const texts = [];
  const songs = [];
  let degraded = 0;
  const askedTexts = Number(options?.maxTexts);
  const maxTexts = Number.isFinite(askedTexts) && askedTexts >= 0 ? Math.floor(askedTexts) : VOICE_MARK_MAX_TEXTS;
  const keepAsText = (body) => { degraded += 1; return body; };
  // 唱歌先剥：否则 [sing:...] 会被 voice 的通用正则误当正文。
  // 长度不再写进正则：空标记必须被剥掉，太长 / 超额的标记改成原位退成普通文本，
  // 否则它会原样当成正文发到群里（旧实现就有这个漏网）。
  let out = src.replace(/\[(sing|唱歌|play|点歌)\s*[:：]\s*([^\]]*)\]/gi, (m0, mode, body) => {
    const song = String(body ?? '').trim();
    if (!song) return '';
    if (song.length > VOICE_MARK_MAX_CHARS) return keepAsText(song);
    songs.push(/^(play|点歌)$/i.test(mode) ? { original: true, query: song } : song);
    return '';
  });
  out = out.replace(/\[(?:voice|语音)\s*[:：]\s*([^\]]*)\]/gi, (m0, body) => {
    const raw = String(body ?? '').trim();
    if (!raw) return '';
    const parts = raw.split(/[:：]/);
    const opts = {};
    // 只认白名单参数；第一个不认识的前缀就停下，整段当文本（避免把「注意:xxx」吞掉）。
    while (parts.length) {
      const head = String(parts[0] || '').trim().toLowerCase();
      if (VOICE_MARK_PROFILES.includes(head)) { opts.profile = head; parts.shift(); continue; }
      if (VOICE_MARK_LANGS.includes(head)) { opts.lang = head; parts.shift(); continue; }
      break;
    }
    const spoken = parts.join(':').trim();
    if (!spoken) return '';
    if (spoken.length > VOICE_MARK_MAX_CHARS || texts.length >= maxTexts) return keepAsText(spoken);
    texts.push({ text: spoken, ...opts });
    return '';
  });
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  return { text: out, texts, songs, degraded };
}

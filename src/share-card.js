// OneBot 的 data.data 常是一层 JSON 字符串。先解码再取字段，否则转义符会混进 URL。
export function parseShareCard(data) {
  let obj = data?.data ?? data?.content ?? data;
  try {
    for (let i = 0; i < 2 && typeof obj === 'string'; i++) obj = JSON.parse(obj);
  } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const titles = [], descs = [], links = [];
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    for (const [k, v] of Object.entries(node)) {
      if (typeof v !== 'string') { walk(v, depth + 1); continue; }
      if (!v.trim()) continue;
      const field = k.toLowerCase();
      if (/icon|preview|thumb|cover|avatar|logo|image|picture|background/.test(field)) continue;
      const rank = ['qqdocurl', 'jumpurl', 'shareurl', 'targeturl', 'url', 'share', 'link', 'href'].indexOf(field);
      if (rank >= 0 || /(?:url|link)$/.test(field)) {
        let url = v.trim().replace(/&amp;/gi, '&');
        if (url.startsWith('//')) url = 'https:' + url;
        if (/^(?:bili2233\.cn|b23\.tv|(?:www\.|m\.)?bilibili\.com)\//i.test(url)) url = 'https://' + url;
        if (!/^https?:\/\//i.test(url) || url.length > 4096) continue;
        try {
          const u = new URL(url);
          if (u.username || u.password || /\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(u.pathname)) continue;
          links.push({ url, rank: rank < 0 ? 10 : rank });
        } catch {}
      } else if (v.length < 300 && !/^https?:\/\//i.test(v)) {
        if (/desc|summary|abstract|subtitle/.test(field)) descs.push(v);
        else if (/^(prompt|nickname|name)$|title/.test(field)) titles.push(v);
      }
    }
  };
  walk(obj, 0);
  const prompt = String(obj.prompt || '').replace(/^\[[^\]]*\]/, '').trim();
  const title = (prompt || titles.find(t => !/^com\./i.test(t)) || String(obj.app || '').trim()).slice(0, 60);
  const desc = (descs.find(t => t !== title && !/^com\./i.test(t)) || '').slice(0, 120);
  const url = links.sort((a, b) => a.rank - b.rank)[0]?.url || '';
  return title || desc || url ? { title, desc, url } : null;
}

// 卡片标题、描述和 @ 昵称不作为用户的转 GIF、裁剪或额外下载指令。
export function videoMessageText(text, segments) {
  if (!Array.isArray(segments) || !segments.some(s => /^(json|ark|xml)$/i.test(s?.type))) return String(text ?? '');
  return segments.filter(s => /^(text|markdown)$/i.test(s?.type))
    .map(s => s.data?.text ?? s.data?.content ?? '').join(' ').trim();
}

export const BILI_RE = /(?<![a-z0-9_.\/-])(?:https?:\/\/|\/\/)?(?:(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z_-]+\/?(?:\?[^\s"'<>\\，。、；：！？（）【】「」,]*)?|(?:www\.|m\.)?bilibili\.com\/video\/(?:BV[0-9A-Za-z]{8,12}|av\d+)[^\s"'<>\\，。、；：！？（）【】「」,]*)/gi;
export const MULTI_PLATFORM_VIDEO_RE = /(?<![a-z0-9_.\/-])(?:https?:\/\/|\/\/)?(?:[a-z0-9-]+\.)*(?:douyin\.com|iesdouyin\.com|xiaohongshu\.com|xhslink\.com|kuaishou\.com|weibo\.(?:com|cn)|t\.cn|tiktok\.com|instagram\.com|x\.com|twitter\.com|reddit\.com)\/(?:(?!,https?:\/\/)[^\s"'<>\\，。、；：！？（）【】「」])*/gi;

const videoCommandTail = /(?:请|能不能|能否|可以|可不可以|帮我|帮忙|麻烦|不要|别|不用)?(?:(?:截取?|剪取?|裁剪?|发我?|给我|要|取)?(?:前|开头|头|中间|正中间)(?=[\d零一二两三四五六七八九十百\s]|$)|(?:截取|裁剪|剪辑|截一下|剪一下|裁一下|截一段|剪一段|裁一段)(?=一下|视频|从|第|\d|$)|(?:(?:发|转|弄|做|要|来|整|压)(?:我)?(?:成|个|一个|一张|一下|下来|出来)?(?:gif|动图|视频|图集|预览|图片)|图集|都发|全发|剩下的|补齐)(?:吧|呗|啊|呀|嘛|哦|吗)?[.,;:!?，。；、！？]*$)/i;

export function videoLinkPart(raw) {
  const index = raw.search(videoCommandTail);
  if (index <= 0 || /[=\u4e00-\u9fff]$/.test(raw.slice(0, index))) return raw;
  return raw.slice(0, index);
}

export function videoCommandText(text) {
  const strip = raw => ' ' + raw.slice(videoLinkPart(raw).length);
  return String(text ?? '').replace(BILI_RE, strip).replace(MULTI_PLATFORM_VIDEO_RE, strip)
    .replace(/https?:\/\/[^\s<>'"，。、；：！？]+/gi, ' ').replace(/^[\s，。、；：！？,;:]+|[\s，。、；：,;:]+$/g, '');
}

export function videoLinkCommands(text, sanitize) {
  const source = String(text ?? '');
  const matches = [...source.matchAll(BILI_RE), ...source.matchAll(MULTI_PLATFORM_VIDEO_RE)].sort((left, right) => left.index - right.index);
  const commands = new Map();
  let prefix = videoCommandText(source.slice(0, matches[0]?.index));
  const leadingCommands = /^(?:请|帮我)?(?:发|转|截|剪|裁)/.test(prefix);
  for (const [index, match] of matches.entries()) {
    const raw = videoLinkPart(match[0]);
    const next = matches[index + 1];
    const gap = source.slice(match.index + raw.length, next?.index);
    // “发视频 A 发GIF B”按前置指令分配。紧贴链接的后缀归当前链接。
    const forNext = leadingCommands && next && /^[\s，,。；;、]/.test(gap);
    const suffix = videoCommandText(gap);
    const command = forNext ? prefix : [prefix, suffix].filter(Boolean).join(' ');
    prefix = forNext ? suffix : '';
    const url = sanitize(raw);
    if (!url) continue;
    if (command || !commands.has(url)) commands.set(url, command);
  }
  return commands;
}

export function videoSegmentTexts(segments) {
  const values = [];
  if (!Array.isArray(segments)) return values;
  for (const seg of segments) {
    const data = seg?.data ?? seg;
    switch (String(seg?.type || '').toLowerCase()) {
      case 'json':
      case 'ark': {
        const url = parseShareCard(data)?.url;
        if (url) values.push(url);
        break;
      }
      case 'xml':
        values.push(String(data.data ?? data.content ?? data).replace(/&amp;/gi, '&'));
        break;
      case 'text':
      case 'markdown':
        values.push(String(data.text ?? data.content ?? data));
        break;
    }
  }
  return values;
}

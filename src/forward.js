// 合并转发消息（合并聊天记录）相关纯函数：
// - 从 OneBot 消息段中提取并清洗 forward id
// - 把 SnowLuma `get_forward_msg` 返回结果格式化为适合 AI 阅读的紧凑结构
// - 暴露每条消息里的图片/表情元数据与嵌套 forward id，供桥接/MCP 进一步读取
//
// 安全原则：
// - forward id 只允许安全字符，长度受限，避免把任意内容当参数传给 OneBot/日志
// - 只格式化，不访问网络；调用方负责“id 必须来自当前会话已见消息”的校验

import { truncateText } from './md-to-plain.js';
import { looksLikeVideo } from './video-frames.js';

export function sanitizeForwardId(value) {
  const s = String(value ?? '').trim();
  if (!s || s.length > 256) return '';
  // 仅用于 OneBot JSON 参数：允许常见 QQ 资源 id 字符，拒绝空白/控制字符。
  if (!/^[\w:.\-/=+@]+$/.test(s)) return '';
  return s;
}

// 从单个 forward 消息段 data 中取 id，供 segmentsToText 与 extractForwardIds 共用。
export function forwardIdFromData(data) {
  const d = data && typeof data === 'object' ? data : {};
  return sanitizeForwardId(d?.id ?? d?.res_id ?? d?.file_id ?? d?.forward_id ?? '');
}

export function extractForwardIds(segments) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object' || seg.type !== 'forward') continue;
    const id = forwardIdFromData(seg.data);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function segmentText(seg) {
  if (typeof seg === 'string') return seg;
  if (!seg || typeof seg !== 'object') return '';
  const d = seg.data ?? {};
  switch (seg.type) {
    case 'text': return String(d.text ?? '');
    case 'at': return d.qq === 'all' ? '@全体成员' : `@${d.qq ?? ''}`;
    case 'face': return `[表情${d.id ?? ''}]`;
    case 'image': return '[图片]';
    case 'record': return '[语音]';
    case 'video': return '[视频]';
    case 'file': return `[文件${d.name ?? ''}]`;
    case 'reply': return '[引用]';
    case 'forward': return '[转发]';
    case 'json': return '[卡片消息]';
    default: return `[${seg.type ?? '未知'}]`;
  }
}

function sanitizeCqString(s) {
  // 如果 get_forward_msg 返回的是 CQ 字符串，转为占位符，避免把 CQ 码原样塞给 AI。
  return String(s ?? '').replace(/\[CQ:[^\]]*\]/gi, '[媒体]');
}

function contentToText(content) {
  if (typeof content === 'string') return sanitizeCqString(content);
  if (Array.isArray(content)) return sanitizeCqString(content.map(segmentText).join('').trim());
  if (content && typeof content === 'object') {
    // 兼容单条 segment 对象（例如 { type:'text', data:{...} }）
    if (content.type) return sanitizeCqString(segmentText(content).trim());
    if (typeof content.text === 'string') return sanitizeCqString(content.text);
    if (Array.isArray(content.content)) return sanitizeCqString(content.content.map(segmentText).join('').trim());
  }
  return '';
}

export function nodeText(node) {
  if (!node || typeof node !== 'object') return '';
  // 标准 OneBot 转发节点：{ type:'node', data:{ name, uin, time, content } }
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const topContent = node.message ?? node.content ?? node.text;
  const dataContent = data.message ?? data.content ?? data.text;
  const text = contentToText(topContent) || contentToText(dataContent);
  return text;
}

function senderName(node) {
  if (!node || typeof node !== 'object') return '';
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const sender = node.sender;
  // 用 truncateText：群名片里带 emoji 时按码元 slice 会留下孤立高代理。
  if (sender && typeof sender === 'object') {
    const name = sender.nickname || sender.card || sender.user_id || '';
    if (name) return truncateText(String(name), 100);
  }
  if (typeof sender === 'string' && sender) return truncateText(String(sender), 100);
  const name = data.name || data.nickname || data.card || data.uin || data.user_id || node.name || node.nickname || '';
  return truncateText(String(name ?? ''), 100);
}

function senderUserId(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const sender = node.sender;
  const uid = sender && typeof sender === 'object' ? sender.user_id : data.uin ?? data.user_id ?? node.uin ?? node.user_id;
  return uid != null ? String(uid) : null;
}

function nodeTime(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const t = node.time ?? data.time;
  return t != null ? Number(t) : null;
}

function nodeMessageId(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const id = node.message_id ?? node.messageId ?? data.message_id ?? data.id ?? null;
  return id != null ? String(id) : null;
}

function nodeMessageSeq(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const seq = node.message_seq ?? node.messageSeq ?? data.message_seq ?? data.seq ?? null;
  return seq != null ? String(seq) : null;
}

function nodeContent(node) {
  if (!node || typeof node !== 'object') return [];
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const topContent = node.message ?? node.content ?? node.text;
  const dataContent = data.message ?? data.content ?? data.text;
  const content = Array.isArray(topContent) ? topContent : Array.isArray(dataContent) ? dataContent : null;
  if (content) return content;
  // 与 contentToText 保持一致：单个消息段也可能承载图片或嵌套转发。
  for (const candidate of [topContent, dataContent]) {
    if (candidate && typeof candidate === 'object') {
      if (candidate.type) return [candidate];
      if (Array.isArray(candidate.content)) return candidate.content;
    }
  }
  // 字符串内容没有可提取的媒体/嵌套转发
  return [];
}

function segmentMedia(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const d = seg.data ?? {};
  if (seg.type === 'image' || seg.type === 'video') {
    const file = String(d.file ?? d.file_id ?? d.filename ?? '');
    const url = String(d.url ?? d.src ?? '');
    if (!file && !url) return null;
    // QQ 短视频会伪装成 image 段（file=*.mp4 / url 带 orgfmt=t264）——按内容判，别按段类型判。
    const kind = (seg.type === 'video' || looksLikeVideo(file, url)) ? 'video' : 'image';
    return { kind, file: file || undefined, url: url || undefined };
  }
  if (seg.type === 'face') {
    const faceId = String(d.id ?? d.face_id ?? '');
    if (faceId) return { kind: 'face', faceId };
  }
  return null;
}

function segmentNestedForwardId(seg) {
  if (!seg || typeof seg !== 'object' || seg.type !== 'forward') return null;
  return forwardIdFromData(seg.data);
}

// 从一段消息内容（数组）中提取图片/表情与嵌套转发 id。
function collectSegmentMeta(content) {
  const media = [];
  const nestedForwardIds = [];
  if (!Array.isArray(content)) return { media, nestedForwardIds };
  for (const seg of content) {
    const m = segmentMedia(seg);
    if (m) media.push(m);
    const nested = segmentNestedForwardId(seg);
    if (nested && !nestedForwardIds.includes(nested)) nestedForwardIds.push(nested);
  }
  return { media, nestedForwardIds };
}

// 从原始 get_forward_msg 数据中收集最多 1000 个嵌套转发 id（不受预览截断影响）。
export function collectNestedForwardIds(data) {
  const raw = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
  const out = new Set();
  for (const node of raw) {
    const content = nodeContent(node);
    if (!Array.isArray(content)) continue;
    for (const seg of content) {
      const nested = segmentNestedForwardId(seg);
      if (nested) out.add(nested);
      if (out.size >= 1000) return [...out];
    }
  }
  return [...out];
}

export function formatForwardResponse(data, options = {}) {
  const maxMessages = Math.max(1, Math.min(100, Number(options.maxMessages) || 50));
  const maxCharsPerMessage = Math.max(1, Math.min(2000, Number(options.maxCharsPerMessage) || 500));
  const raw = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
  const total = raw.length;
  const truncatedByCount = total > maxMessages;
  let textTruncated = false;
  const messages = raw.slice(0, maxMessages).map((node, index) => {
    const fullText = nodeText(node);
    // 切点落在代理对中间时必须前移一个码元（判据与 md-to-plain.js 的 splitForQQ 一致）：
    // `slice(0, max)` 是按 UTF-16 码元切的，emoji/生僻字会被切成孤立高代理，
    // 那半个字符既不是合法文本，写进提示词或日志后还会渲染成乱码或替换符。
    let cut = maxCharsPerMessage;
    const cutCode = fullText.charCodeAt(cut - 1);
    if (cutCode >= 0xd800 && cutCode <= 0xdbff) cut -= 1;
    // 与 splitForQQ 相同：切点被逼到 0 时至少保留一个完整码点，
    // 否则 maxCharsPerMessage=1 且开头是 emoji 会让整条预览变成空串。
    if (cut === 0) {
      const first = fullText.charCodeAt(0);
      const second = fullText.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
    }
    const text = fullText.slice(0, cut);
    if (fullText.length > maxCharsPerMessage) textTruncated = true;
    const content = nodeContent(node);
    const meta = collectSegmentMeta(content);
    return {
      index: index + 1,
      sender: senderName(node),
      userId: senderUserId(node),
      time: nodeTime(node),
      messageId: nodeMessageId(node),
      messageSeq: nodeMessageSeq(node),
      text,
      media: meta.media,
      nestedForwardIds: meta.nestedForwardIds
    };
  });
  return {
    total,
    nestedForwardIds: collectNestedForwardIds(raw),
    truncated: truncatedByCount || textTruncated,
    textTruncated,
    messages
  };
}

/**
 * 把 formatForwardResponse 的结果渲染成「模型直接能读」的一段文本。
 * 唤醒路径会用它把聊天记录自动展开进提示词，让模型不必先调工具就能接话。
 * @param {string} id 转发 id（只用于提示，方便模型需要时再查）
 * @param {{messages?:Array,total?:number,truncated?:boolean}} formatted formatForwardResponse 的返回值
 * @param {{mediaCount?:number,maxLines?:number}} options mediaCount=本次已经直接附上的图片数
 */
export function forwardPreviewText(id, formatted, options = {}) {
  const messages = Array.isArray(formatted?.messages) ? formatted.messages : [];
  const total = Number(formatted?.total) || messages.length;
  const mediaCount = Math.max(0, Number(options.mediaCount) || 0);
  const maxLines = Math.max(1, Math.min(100, Number(options.maxLines) || 20));
  if (!messages.length) {
    return `【群友转发的聊天记录（id=${id}）】读不出内容（可能已过期或没有权限）。`;
  }
  const head = `【群友转发的聊天记录（id=${id}，共 ${total} 条${formatted?.truncated ? '，这里只展开了前几条' : ''}）】`;
  const lines = [head];
  let count = 0;
  for (const m of messages) {
    if (count >= maxLines) break;
    count += 1;
    const body = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
    const mediaN = Array.isArray(m?.media) ? m.media.length : 0;
    const mediaTail = mediaN ? `［${mediaN} 个媒体］` : '';
    lines.push(`${m?.index ?? count}. ${m?.sender || '某人'}：${body || '（没写文字）'}${mediaTail}`);
    const nested = Array.isArray(m?.nestedForwardIds) ? m.nestedForwardIds : [];
    if (nested.length) {
      lines.push(`   ↑ 这条里还套了一层聊天记录（id=${nested[0]}），需要时再调 qq_get_forward_msg 展开。`);
    }
  }
  // 注意用 total 而不是 messages.length：格式化阶段可能已经按 maxMessages 截过，两者不相等。
  const rest = Math.max(0, Math.max(total, messages.length) - count);
  if (rest > 0) lines.push(`（后面还有 ${rest} 条没展开，需要时用 qq_get_forward_msg 看全部。）`);
  if (mediaCount > 0) {
    lines.push(`（里面 ${mediaCount} 张图片已经直接附在本次消息里：看得清就按你看到的接话，看不清就说看不清，别编。）`);
  }
  return lines.join('\n');
}


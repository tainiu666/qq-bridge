// OneBot 消息段转文本 + 语音条转写（从 bridge.js 拆出）。
// 依赖由 bridge.js 注入，保留测试夹具对 readJsonSafe/listenRecord/log 的替换能力。
export function createBridgeSegments({
  root,
  path,
  log = () => {},
  readJsonSafe,
  listenRecord,
  renderVoiceLine,
  parseShareCard,
  forwardIdFromData,
} = {}) {
// 听懂语音条：QQ 的 record 段默认只会被拍平成「[语音]」，
// 模型对里头说什么完全无知 —— 群里有人发日语语音、发娇喘、发唱歌全等于聋了。
// 这里给配置开个口子（socialV2.voice.listen），默认打开，转不出来就退回「[语音]」。
let voiceListenCache = null;
let voiceListenCacheAt = 0;
function voiceListenOptions() {
  const now = Date.now();
  if (voiceListenCache && now - voiceListenCacheAt < 10000) return voiceListenCache;
  let opts = { enabled: true, lang: 'auto', timeoutMs: 25000 };
  try {
    const c = readJsonSafe(path.join(root, 'config.json'), {});
    const v = c?.socialV2?.voice?.listen || {};
    opts = {
      enabled: v.enabled !== false,
      lang: String(v.lang || 'auto'),
      timeoutMs: Number(v.timeoutMs) || 25000
    };
  } catch {}
  voiceListenCache = opts;
  voiceListenCacheAt = now;
  return opts;
}

async function transcribeRecordSegment(data, messageId) {
  const opts = voiceListenOptions();
  if (!opts.enabled) return '';
  try {
    const res = await listenRecord(root, data, { lang: opts.lang, timeoutMs: opts.timeoutMs, messageId });
    return res?.ok ? renderVoiceLine(res) : '';
  } catch {
    return '';
  }
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true, includeAt = true, messageId = '', transcribeVoice = true, recordTranscripts } = options ?? {};
  // 有些 OneBot 实现直接把纯文本消息放在 message 字段里（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        // 记账用（includeAt=false）：@ 里的昵称不算她挨骂的内容。
        // 否则「@丑八怪 你说话真难听」会白白背上「丑八怪」那 2 分。
        if (!includeAt) break;
        if (d.qq === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成 QQ 号
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      // 市场表情（mface）在部分网关实现里出现：有 summary 就用它，别让模型只看到 "[mface]"。
      case 'mface': out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`); break;
      case 'image': out.push('[图片]'); break;
      case 'record': {
        // 转写成功就把文字塞进去（[语音(ja):こんにちは]），失败/超时退回 [语音]
        const said = transcribeVoice
          ? (recordTranscripts?.get(seg) ?? await transcribeRecordSegment(d, messageId))
          : '';
        if (transcribeVoice) recordTranscripts?.set(seg, said);
        out.push(said || '[语音]');
        break;
      }
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回复段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              // 引用里必须有消息 id：否则模型既看不到被引用的图，也没有 id 能去取，
              // 只能拿上下文里更早的图硬猜（实测会描述成另一张）。
              const quoted = String(info.text || '');
              const hasPic = /\[图片\]|\[表情|\[视频/.test(quoted);
              replyText = `[引用 ${parts.join('：')}｜引用消息id=${d.id}${hasPic ? '｜要这图/视频请调 qq_get_message_images，messageId 就用这个 id' : ''}]`;
            }
          } catch {}
        }
        out.push(replyText || `[引用消息｜引用消息id=${d.id}]`);
        break;
      }
      case 'ark':
      case 'json': {
        // 【2026-11-12 修·卡片读不到】原来只输出「[卡片消息]」三个字，
        // 卡片里的标题/描述/链接全被扔掉 —— 群友发 B站小程序分享，她只能回
        // 「我只看到卡片消息」。实测 SnowLuma 侧是解出 「[卡片:哔哩哔哩]」的，
        // 内容就在 data.data 那段 JSON 里，我们自己也能读。
        const card = parseShareCard(d);
        if (card) {
          const bits = [];
          if (card.title) bits.push('卡片:' + card.title);
          if (card.desc) bits.push(card.desc);
          if (card.url) bits.push('链接:' + card.url);
          out.push('[' + bits.join('｜') + ']');
          // 链接给模型看了，但自动回传那条路要拿到 URL —— 打一条日志便于排查
          if (card.url) log('[card] 解析到分享卡片：' + card.title + ' → ' + card.url);
        } else {
          out.push('[卡片消息]');
        }
        break;
      }
      // markdown：SnowLuma 1.14.9 的线上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起还会带上 `data.text`。两个形状都读，这样将来升级 SnowLuma 运行时不会退化成
      // 字面量 `[markdown]` 被喂给模型。SDK 的 KnownMessageSegment 联合里没有 markdown，
      // 所以段类型是运行时多出来的 —— 这正是 default 分支原来会命中的情况。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[转发消息 id=${fid}]` : '[转发消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}


  return { voiceListenOptions, transcribeRecordSegment, segmentsToText };
}

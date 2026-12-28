import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { isQqEmptyReceipt } from '../video-send/receipt.js';
import { runBounded, transcodeBudget } from '../resource-budget.js';
import { checkGroupMedia, inspectAfterRetry } from './video-history.js';

/**
 * QQ 发图：发前按尺寸/体积分级降档，再经发送队列与 transport 投递。
 *
 * 原语义自 src/bridge.js 提取：校验时点（入队时捕获发送闸门、真正发送前校验、
 * 缩图后再校验一次）。群图集和 GIF 仅在两次历史核对确认缺失时重试。
 */

export function createImageSender({
  cfg,
  fs,
  path,
  STATE_DIR,
  execFile,
  log,
  captureSendGuard,
  messageSendQueue,
  normalizeConvKeyInput,
  messageTransport,
  bot,
  SEND_TIMEOUT_MS,
  deliveryError,
  getVideoSelfId, readVideoHistory, historyDelay, recentOutboundMessageIds,
}) {
  // ── 发图前统一过尺寸：QQ 上传超大分辨率的图会静默失败（不回 message_id，报 no message receipt）。
  // 实测 1899×2847 / 465KB 的 JPG 发不出去，缩到长边 1600（154KB）立刻成功；1080×1619 原样能发。
  // 所以阈值定 1800：超过就用 ffmpeg 缩到 1600 再发，转 JPEG 质量 3。
  const QQ_IMG_MAX_EDGE = 2560;
  // 2026-12-03：长边 1800→2560（主人要求更高清）。但历史上 1899×2847/465KB 的图 QQ 就曾
  // 回 no message receipt（缩到 1600/154KB 才成），所以像素放宽后必须再压体积：
  // 超过这个字节数就逐级降档，宁可小一点也要发得出去。
  const QQ_IMG_MAX_BYTES = 1.2 * 1024 * 1024;

  function imagePixelSize(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), ext: 'png' };
    }
    // 2026-11-09 修复：只认 PNG/JPEG 时，动图 GIF 与 WebP 一律返回 null，
    // 于是「发图前统一缩图」对它们完全跳过 —— 大分辨率动图原样发给 QQ，静默失败（不回 message_id）。
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
      try { return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), ext: 'gif' }; } catch { return null; }
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      try {
        const kind = buf.toString('ascii', 12, 16);
        if (kind === 'VP8 ') {
          return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, ext: 'webp' };
        }
        if (kind === 'VP8L') {
          const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
          return {
            w: 1 + (((b1 & 0x3f) << 8) | b0),
            h: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
            ext: 'webp'
          };
        }
        if (kind === 'VP8X') {
          const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
          const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
          return { w, h, ext: 'webp' };
        }
      } catch { return null; }
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), ext: 'jpg' };
        }
        i += 2 + len;
      }
    }
    return null;
  }

  // 单次 ffmpeg 缩放转码。首档与逐级降档共用这一份，避免两处参数/回调漂移。
  function transcodeForQQ(ffmpeg, input, output, edge, quality, landscape) {
    // 与视频/GIF 共用转码并发预算，避免多张图集同时缩图时冲出过多 ffmpeg 进程。
    return runBounded(transcodeBudget, () => new Promise((resolve, reject) => {
      execFile(ffmpeg, [
        '-y', '-loglevel', 'error', '-i', input,
        // 别用 min(a,b) 表达式：filtergraph 里逗号是链分隔符，必须写成 \, 才不会被切断。
        // 按长短边决定缩放方向，-2 让另一边自动按比例取偶数，最稳。
        '-vf', landscape ? ('scale=' + edge + ':-2') : ('scale=-2:' + edge),
        '-q:v', quality, output
      ], { timeout: 25000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
    }));
  }

  async function shrinkImageForQQ(buffer) {
    const size = imagePixelSize(buffer);
    if (!size) return buffer;
    if (size.w <= QQ_IMG_MAX_EDGE && size.h <= QQ_IMG_MAX_EDGE) return buffer;
    // 2026-11-09 修复：这里原来只读 cfg.voice?.ffmpegPath，而同文件另外三处（视频抽帧/音频检查/
    // 视频下载）读的都是 cfg.socialV2?.voice?.ffmpegPath。配置按后者写的时候，缩图永远落到裸
    // "ffmpeg" 上，PATH 里没有就静默缩图失败，超尺寸图原样发送，QQ 侧不回执（=图发不出去）。
    const ffmpeg = resolveMediaFfmpegPath(cfg);
    // 2026-11-05 审计修复：原来用固定文件名 _qq_img_in/_qq_img_out，
    // 而发送链是按会话独立的 —— 两个群同时发大图会互相覆盖，finally 里还会把对方
    // 正在读的文件删掉，表现为「串图」或缩图静默失败。加 pid+随机串彻底隔离。
    const imgTag = process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const tmpIn = path.join(STATE_DIR, '_qq_img_in_' + imgTag + '.' + size.ext);
    const tmpOut = path.join(STATE_DIR, '_qq_img_out_' + imgTag + '.jpg');
    const landscape = size.w >= size.h;
    fs.writeFileSync(tmpIn, buffer);
    try {
      await transcodeForQQ(ffmpeg, tmpIn, tmpOut, QQ_IMG_MAX_EDGE, '3', landscape);
      let out = fs.readFileSync(tmpOut);
      if (!out.length) return buffer;
      // 体积兜底（2026-12-03）：按 2560 缩完如果还超过 1.2MB，逐级降到 QQ 一定吃得下的档位。
      for (const step of [[2048, 4], [1800, 4], [1600, 5]]) {
        if (out.length <= QQ_IMG_MAX_BYTES) break;
        try {
          await transcodeForQQ(ffmpeg, tmpIn, tmpOut, step[0], String(step[1]), landscape);
          const smaller = fs.readFileSync(tmpOut);
          if (smaller.length) out = smaller;
        } catch (err) {
          log('[发图] 体积兜底降档失败（保留上一档）：' + (err?.message ?? err));
          break;
        }
      }
      log('[发图] 原图 ' + size.w + 'x' + size.h + ' 超尺寸，已缩到长边 ' + QQ_IMG_MAX_EDGE + '（' + Math.round(buffer.length / 1024) + 'KB → ' + Math.round(out.length / 1024) + 'KB）');
      return out;
    } catch (error) {
      log('[发图] 缩图失败（照原样发）：' + (error?.message ?? error));
      return buffer;
    } finally {
      try { fs.unlinkSync(tmpIn); } catch {}
      try { fs.unlinkSync(tmpOut); } catch {}
    }
  }

  function sendImageToQQ(key, buffer, options = {}) {
    const guard = captureSendGuard(key, { ai: true });
    const assertAllowed=()=>{ guard(); options.checkMedia?.(); };
    return messageSendQueue.enqueue(key, () => sendImageToQQNow(key, buffer, assertAllowed, options));
  }

  async function sendImageToQQNow(key, buffer, assertAllowed, { gallery = false, onQuiet, onRetry, checkMedia, retryOnEmptyReceipt = true, onRiskSignal }) {
    const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!m) throw new Error('会话 key 格式应为 group:群号 或 private:QQ号');
    // 2026-11-05 审计修复：发图以前完全绕过暂停闸门（文字停了图还在发）。
    // 这里补上最后一道出站闸门，和文字回复用同一套判定。
    assertAllowed();
    const finalBuf = await shrinkImageForQQ(buffer);
    assertAllowed();
    const seg = { type: 'image', data: { file: 'base64://' + finalBuf.toString('base64') } };
    const gif = /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6));
    const self = m[1] === 'group' && (gallery || gif) && getVideoSelfId?.();
    const guard = () => {
      assertAllowed();
      if (self !== getVideoSelfId()) throw new Error('QQ 账号已变化');
    };
    const opts = { timeoutMs: SEND_TIMEOUT_MS, label: 'QQ 发送图片', info: { kind: 'image', preview: '[图片]' } };
    let started, priorImages;
    if (checkMedia) opts.beforeSubmit=assertAllowed;
    if (self) opts.beforeSubmit = () => {
      guard();
      started = Date.now();
      // 只排除本次提交前本群已有确切回执的图片，避免连发时上一张挡住下一张。
      priorImages = new Set((recentOutboundMessageIds?.(m[0], 40) ?? [])
        .filter(r => r.kind === 'image' && r.at >= started - 10000 && r.at <= started)
        .map(r => String(r.messageId)));
    };
    const submit = () => messageTransport.sendSdk(bot, m[1], m[2], [seg], opts);
    const delivery = await submit();
    if (delivery.status === 'unconfirmed') {
      const riskEmpty = isQqEmptyReceipt(delivery);
      if (riskEmpty) { try { onRiskSignal?.(delivery); } catch {} }
      if (self && !(riskEmpty && retryOnEmptyReceipt === false)) {
        const check = await checkGroupMedia({ media: 'image', onQuiet, delivery, group: m[2], self, started,
          ended: Date.now(), priorImages, read: readVideoHistory, guard, delay: historyDelay });
        log('[发图] ' + (gif ? 'GIF' : '图集') + ' 群历史核对结果 ' + check);
        if (check === 'absent') {
          try {
            guard();
            opts.beforeSubmit = () => {
              guard();
              started = Date.now();
              onRetry?.();
            };
            const retry = await submit();
            if (retry.status === 'sent') return retry.data;
            if (retry.status === 'unconfirmed') {
              const state = await inspectAfterRetry({ media: 'image', onQuiet: gallery ? undefined : onQuiet, group: m[2], self, started,
                ended: Date.now(), priorImages, read: readVideoHistory, guard, delay: historyDelay });
              log('[发图] 重试后复核：' + state);
            }
          } catch { /* 首次提交仍有不确定性，不能让上层再补发。 */ }
          log('[发图] 单次重试未确认，不再重发');
          return null;
        }
      }
      log('[发图] ' + (riskEmpty && retryOnEmptyReceipt === false
        ? '空回执疑似风控，按未知态处理（不重试）'
        : '没拿到回执/发送后断链，按未知态处理（不重发）') + '：' + String(delivery.error || '回执缺失').slice(0, 90));
      return null;
    }
    if (delivery.status !== 'sent') throw deliveryError(delivery);
    return delivery.data;
  }

  return { sendImageToQQ };
}

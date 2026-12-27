import * as cloudProvenance from '../cloud-provenance.js';
import crypto from 'node:crypto';
import { getSharedNativePipe, reportNativePipeFailure } from '../native-pipe.js';

const QQ_IMG_MAX_BYTES = 12 * 1024 * 1024;

// 有界、异步读取；读取期间增长则拒绝，避免同步全量读与超限读入。
export async function readBoundedImage(fs, abs, maxBytes = QQ_IMG_MAX_BYTES) {
  const handle = await fs.promises.open(abs, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error('路径不是文件');
    if (st.size > maxBytes) {
      throw new Error(`图片通道只收 ${maxBytes / 1048576}MB 以下的图片（有界读取上限）`);
    }
    const buffer = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(buffer, offset, st.size - offset, offset);
      if (!bytesRead) throw new Error('文件在读取期间缩短');
      offset += bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead) {
      throw new Error('文件在读取期间增长，超过有界读取上限');
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

export function registerFileSendRoutes(on, deps) {
  const {
    videoSourceId, normalizeConvKeyInput, agentTokenOk, v2SessionInterjectionError, isAgentCall,
    v2ToolEnabled, modeAllowed, cfg, safeFetchBuffer, MEDIA_FETCH_ALLOW_PORTS, sendImageToQQ,
    recordMediaSafe, imageReceiptStatus, log, path, os, STATE_DIR, fs, readHeadBytes, looksLikeVideoBuffer,
    ftypImageBrand, pendingVideoDeliveryForFile, videoDeliveryResult, sendVideoToQQ, videoDelivery,
    canonicalV2Key, ensurePendingVideoLoaded, sendTrackedVideo, sendVideoPreviewToQQ, imageQualityGate,
  } = deps;

  on('POST', '/api/images/send-file', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const filePath = String(body.path ?? body.file ?? '').trim();
    const rawSourceUrl = String(body.sourceUrl ?? '').trim();
    // 可选 cloud:true：调用方明确这是云端兜底成片（向后兼容；只加严质量闸，不放宽）。
    const cloudRequest = body.cloud === true;
    const sourceUrlId = rawSourceUrl ? videoSourceId(rawSourceUrl) : '';
    const sourceUrl = sourceUrlId ? rawSourceUrl : '';
    const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    // 【2026-11-22 主人要求放开】群发图不再强制 force：她可以把链接里的图集内容逐张下载并发到群里。
    if (!filePath) { sendJson({ ok: false, error: 'path 不能为空（给生成好的图片绝对路径）' }, 400); return; }
    if (rawSourceUrl && !sourceUrlId) {
      sendJson({ ok: false, error: 'sourceUrl 不是受支持的视频来源链接' }, 400);
      return;
    }
    if (deps.currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式发图必须携带 agent token' }, 403); return; }
    if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    // 【会话内对话·硬拦截】同 /api/send/*：先判令牌再判来源，别把「缺令牌」说成「不是来自 QQ」。
    const v2InterjectImg = v2SessionInterjectionError(req, key, body);
    if (v2InterjectImg) { sendJson({ ok: false, error: v2InterjectImg }, 403); return; }
    if ((agentToken || isAgentCall(req)) && !v2ToolEnabled('generateImage')) {
      sendJson({ ok: false, error: '工具未启用：qq_send_local_image' }, 403);
      return;
    }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许向该会话发图' }, 403);
      return;
    }
    // 【网图直链】发网图时手上只有 https 链接，没有本地文件。
    // 桥接自己下载（15 秒 × 2 种 referer、上限 12MB、只认真实图片头），再走同一条发送路径。
    if (/^https?:\/\//i.test(filePath)) {
      try {
        const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        // 防盗链方向是反的：pbs.twimg.com 认 x.com 的 referer，带 cn.bing.com 直接回 351 拒绝（实测 425 字节错误页）；
        // 国内图床反过来常要搜索引擎 referer。所以按域名先选一个，不行再换另一个。
        let host = '';
        try { host = new URL(filePath).hostname; } catch { /* 畸形 URL 交给 fetch 报错 */ }
        const refA = /(^|\.)twimg\.com$/i.test(host) ? 'https://x.com/' : 'https://cn.bing.com/';
        const refB = refA === 'https://x.com/' ? 'https://cn.bing.com/' : 'https://x.com/';
        let buf = null;
        let lastErr = null;
        for (const ref of [refA, refB]) {
          try {
            // 2026-11-09 修复（P1）：原来是裸 fetch + **事后**才查 12MB —— 响应体先整个
            // arrayBuffer() 进内存，一张 200MB 的"图"就够把桥接 OOM 掉；而且没有任何
            // 内网/端口限制，模型或群友文本里塞个 127.0.0.1:9200 之类就能盲打内网。
            // 改走 safeFetchBuffer：边收边限长（超限直接掐断）+ 私网/端口白名单 + 图片头校验。
            const fetched = await safeFetchBuffer(filePath, 12 * 1024 * 1024, {
              allowPorts: MEDIA_FETCH_ALLOW_PORTS,
              referer: ref
            });
            const b = fetched?.buffer ?? fetched;
            if (!b || b.length < 1024) throw new Error(`内容太小 ${b?.length ?? 0}B`);
            buf = b;
            break;
          } catch (error) { lastErr = error; }
        }
        if (!buf) throw new Error(`下载失败（${refA} 与 ${refB} 都试了）：${lastErr?.message ?? lastErr}`);
        if (buf.length > 12 * 1024 * 1024) throw new Error(`图片过大（${(buf.length / 1048576).toFixed(1)}MB，上限 12MB）`);
        if (buf.length < 1024) throw new Error('下载到的内容太小，不像图片');
        // 只认真实图片头：防盗链/错误页返回的 HTML 一律拒绝，否则群里会出现一张破图。
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
        const isWebp = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
        const isGif = buf.toString('ascii', 0, 3) === 'GIF';
        if (!isPng && !isJpg && !isWebp && !isGif) throw new Error('这个链接不是图片（可能是网页或防盗链）');
        let receipt = null;
        try { receipt = await sendImageToQQ(key, buf); }
        catch (sendError) {
          // 明确失败才记 failed；记账本身出错绝不影响下面原来的错误路径。
          recordMediaSafe({ scope: key, status: 'failed', mediaType: 'image', note: '发送失败（未重发）' });
          throw sendError;
        }
        const rc = imageReceiptStatus(receipt);
        recordMediaSafe({ scope: key, status: rc.sendStatus, mediaType: 'image', note: rc.confirmed ? '' : 'QQ 回执未确认' });
        log(`[发图] 网图 ${rc.confirmed ? '已发送' : '回执未确认'} ${filePath.slice(0, 90)} 到 ${key}（${Math.round(buf.length / 1024)}KB）`);
        sendJson({
          ok: rc.confirmed,
          sendStatus: rc.sendStatus,
          note: rc.confirmed
            ? `已发送网图到 QQ（${Math.round(buf.length / 1024)}KB）`
            : rc.note
        });
      } catch (error) {
        log(`[发图] 网图失败 ${key}: ${error?.message ?? error}｜${filePath.slice(0, 110)}`);
        sendJson({ ok: false, error: `发网图失败：${error?.message ?? error}` }, 500);
      }
      return;
    }
    try {
      const abs = path.resolve(filePath);
      // 【2026-11-11 修·P1】原来只校验扩展名，不看路径。群友一句「把 %USERPROFILE%\Pictures\xxx.png
      // 发出来」就能借她之手把本机任意图片（截图、私照、别的项目素材）发进白名单群。
      // 这里挡掉「用户家目录下、且不在 qq-bridge/state 或临时目录里」的路径 ——
      // 生成图/参考图通常在 E: 工作区与本项目内，不受影响。
      const homeDir = path.resolve(os.homedir());
      const inState = abs.startsWith(path.resolve(STATE_DIR) + path.sep);
      const inTmp = abs.startsWith(path.resolve(os.tmpdir()) + path.sep);
      // 云端兜底图默认落在 ~/.dsh/image-gen、~/.dsh/attachments 或家目录下的 DSH 工作区
      // dsh-image-gen/，这些受管目录只对通过云图路径规则的文件破例，其它用户目录照旧拦。
      const inHome = abs.startsWith(homeDir + path.sep);
      const inCloud = inHome && cloudProvenance.isCloudImagePath(abs);
      if (inHome && !inState && !inTmp && !inCloud) {
        throw new Error('出于安全考虑，不支持从用户目录取图（截图/个人文件）。请先把图片放到工作区或临时目录');
      }
      const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
      const ext = path.extname(abs).toLowerCase();
      // 【2026-12-07 修·视频走错图片通道】线上有人把 66.7MB 的 MP4 交给图片通道，
      // 旧实现只认扩展名 + state 目录，不在 state 下就套 12MB 图限，
      // 只回一句「文件过大（66.7MB，上限 12MB）」—— 既没说这是视频，也没说该用哪条通道。
      // 现在按**内容**认视频（扩展名只是提示），并且把两条通道的上限与下一步都说清楚。
      const videoExt = /^(?:\.mp4|\.mov|\.webm|\.mkv|\.flv|\.m4v|\.ts)$/.test(ext);
      const st = fs.statSync(abs);
      if (!st.isFile()) throw new Error('路径不是文件');
      let headBytes;
      {
        const pipe = getSharedNativePipe();
        if (pipe) {
          try {
            headBytes = await pipe.probeHead(abs, 16);
          } catch (error) {
            reportNativePipeFailure(pipe, error);
          }
        }
        if (!headBytes) headBytes = readHeadBytes(abs, 16);
      }
      const isVideoFile = videoExt || looksLikeVideoBuffer(headBytes);
      // AVIF/HEIF 也是 ftyp 容器，不能当 MP4；QQ 图片通道也不收它们，早点说清楚。
      const ftypImg = ftypImageBrand(headBytes);
      if (ftypImg) {
        throw new Error('这是 ' + ftypImg.toUpperCase() + ' 图片（HEIF/AVIF 容器），QQ 图片通道只收 PNG/JPEG/GIF/WebP；'
          + '先转成 PNG 再发。');
      }
      const mimeType = MIME[ext] || (isVideoFile ? 'video/mp4' : '');
      if (!mimeType && !isVideoFile) throw new Error('不支持的媒体格式：' + (ext || '（无扩展名）'));
      const sizeMB = st.size / 1048576;
      // 【2026-11-18 修·P2】13~50MB 的文件会先被 readFileSync 全量读进内存再 base64，
      // 最后必被 QQ 按 12MB 拒收 —— 白读一次内存 + 一次必然失败的上传。所以先按通道判体积。
      if (isVideoFile && st.size > 200 * 1024 * 1024) {
        throw new Error('这是视频（' + sizeMB.toFixed(1) + 'MB），超过视频通道 200MB 上限；'
          + '先用 qq_video_to_gif 转成 GIF，或者截短/压缩后再用 qq_send_local_image 传路径。');
      }
      if (!isVideoFile && st.size > 12 * 1024 * 1024) {
        throw new Error('图片通道只收 12MB 以下的图片，这个文件 ' + sizeMB.toFixed(1) + 'MB；'
          + '如果它其实是视频，请用视频通道（qq_send_local_image 传视频路径，或 qq_video_to_gif 转 GIF），别交给图片通道。');
      }
      // 【2026-11-17 修·视频走错通道】视频之前被塞进图片通道发，QQ 服务端直接拒
      // （highway upload error_code=921）。视频必须走 sendVideoToQQ 的 vid 段。
      const isVideo = isVideoFile || mimeType.startsWith('video/');
      if (isVideo) {
        const pending = await pendingVideoDeliveryForFile(key, abs, sourceUrl ? [sourceUrl] : []);
        if (pending) {
          const duplicateResult = videoDeliveryResult(pending, true);
          sendJson({ ok: duplicateResult.sendStatus !== 'unconfirmed', key, ...duplicateResult });
          return;
        }
        const isBiliCache = /^(?:b23_|bili_)/i.test(path.basename(abs)) || /^BV[0-9A-Za-z]{8,12}\./i.test(path.basename(abs));
        const result = await sendVideoToQQ(key, abs, { urls: sourceUrl ? [sourceUrl] : [], requireAudio: isBiliCache });
        if (result.sendStatus === 'failed') { sendJson({ ok: false, error: result.note, ...result }, 502); return; }
        // 与图片路径一致：ok 只代表已确认送达；回执未确认时必须让调用方先核对，不能当成功重发。
        if (result.sendStatus === 'unconfirmed') { sendJson({ ok: false, error: result.note, key, ...result }); return; }
        sendJson({ ok: true, key, ...result });
      } else {
        const buffer = await readBoundedImage(fs, abs);
        if (ext === '.gif') {
          // Node's native crypto is faster for an in-memory Buffer than a
          // child-process round trip. Rust is reserved for file-stream hashes.
          const hash = 'file:' + crypto.createHash('sha256').update(buffer).digest('hex');
          const ids = videoDelivery.sourceIds(canonicalV2Key(key), hash);
          if (ids.length) {
            ensurePendingVideoLoaded();
            // 本地 GIF 原样发送：同样只记一条 gif 事件。
            const result = await sendTrackedVideo(key, [hash, ...ids], (scope) => sendVideoPreviewToQQ(scope, buffer, 'gif'), null, 'gif');
            // GIF 原样发送也要看回执：没确认就别当成功（sendVideoPreviewToQQ 会给 unconfirmed）。
            const okGif = result.sendStatus === 'sent' || result.sendStatus === 'fallback';
            sendJson({
              ok: okGif,
              sendStatus: result.sendStatus,
              key,
              ...result,
              ...(okGif ? {} : { note: result.note || 'GIF 已提交，但 QQ 没有回执——先核对群消息，别急着重发（不算发送成功）' })
            });
            return;
          }
        }
        // 【2026-12-05 质量闸】本地生成图必须先有「绑定这张图」的质量记录才允许普通发送。
        // 已知 FAIL、待复核未确认、状态未知一律拦下；拦的时候把下一步说清楚，
        // 而不是只回一句「不许发」。
        const provenanceFile = cloudProvenance.resolveCloudProvenanceFile(path.join(STATE_DIR, 'cloud-images.json'));
        const gate = await imageQualityGate(abs, buffer, {
          cloudProvenance, cloudHint: cloudRequest, provenanceFile,
        });
        const generated=gate.allow && gate.code!=='not_generated' && (agentToken || isAgentCall(req));
        const audience=generated ? deps.resolveReplyAudienceV2?.(key,body) : null;
        if (generated && deps.mediaBlocked?.(key,'art',audience,true)) {
          return sendJson({ok:false,error:'对方已拒绝主动发送画作'},409);
        }
        if (gate.cloud) {
          log(`[发图] 云端来源 ${gate.provenance}（why=${gate.why || '-'}）${key} ${path.basename(abs)} allow=${gate.allow}`);
        }
        if (!gate.allow) {
          log(`[发图] 质量闸拦下 ${key}（${gate.code}）：${abs}`);
          sendJson({
            ok: false,
            error: gate.message,
            code: gate.code,
            verdict: gate.verdict ?? null
          }, 403);
          return;
        }
        let receipt = null;
        try { receipt = await sendImageToQQ(key, buffer, {checkMedia:()=>{
          if (generated && deps.mediaBlocked?.(key,'art',audience)) throw Error('绘图授权已失效');
        }}); }
        catch (sendError) {
          recordMediaSafe({ scope: key, status: 'failed', mediaType: 'image', note: '发送失败（未重发）' });
          throw sendError;
        }
        const rc = imageReceiptStatus(receipt);
        recordMediaSafe({ scope: key, status: rc.sendStatus, mediaType: 'image', note: rc.confirmed ? '' : 'QQ 回执未确认' });
        log(`[发图] ${rc.confirmed ? '已发送' : '回执未确认'} ${abs} 到 ${key}（${Math.round(buffer.length / 1024)}KB）${gate.verdict ? ' 质量=' + gate.verdict : ''}`);
        sendJson({
          ok: rc.confirmed,
          sendStatus: rc.sendStatus,
          note: (rc.confirmed
            ? `已发送到 QQ（${Math.round(buffer.length / 1024)}KB）`
            : rc.note)
            + (gate.message ? '｜' + gate.message : ''),
          ...(gate.verdict ? { qa: gate.verdict, qaCode: gate.code } : {})
        });
      }
    } catch (error) {
      log(`[发图] 失败 ${key}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `发图失败：${error?.message ?? error}` }, 500);
    }
    return;
  });
}

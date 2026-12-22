export function registerStickersRoutes(on, deps) {
  const {
    cfg, syncStickerLibrary, formatStickerList, applyStickerNoteV2, setStickerRemarkV2
  } = deps;

  on('GET', '/api/stickers', async ({ url, sendJson }) => {
    const query = String(url.searchParams.get('query') ?? '').trim();
    const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
    const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
    // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
    try {
      const synced = await syncStickerLibrary(false);
      const list = formatStickerList(synced?.entries ?? deps.stickerEntries, query, count);
      sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? deps.stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: deps.stickerStoreWritable });
    } catch (error) {
      sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
    }
  });

  on('POST', '/api/stickers/sync', async ({ sendJson }) => {
    try {
      const synced = await syncStickerLibrary(true);
      if (!synced) return sendJson({ ok: false, error: '收藏表情同步不可用，已保留缓存' }, 503);
      sendJson({ ok: true, total: synced?.entries?.length ?? deps.stickerEntries.length, syncedAt: synced?.syncedAt ?? deps.stickerSyncedAt });
    } catch (error) {
      sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
    }
  });

  on('POST', '/api/stickers/note', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const stickerId = String(body.stickerId ?? '').trim();
    const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
    const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
    const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
    if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
    const entry = await applyStickerNoteV2(stickerId, note, tags, usage);
    if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
    sendJson({ ok: true, sticker: entry });
  });

  on('POST', '/api/stickers/remark', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const stickerId = String(body.stickerId ?? '').trim();
    if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
    try {
      const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
      sendJson({ ok: true, sticker: entry });
    } catch (error) {
      sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
    }
  });
}

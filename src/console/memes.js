export function registerMemesRoutes(on, deps) {
  const {
    listMemeWiki, readMemeMiss, removeMemeWiki, log, addMemeWiki
  } = deps;
  // ── 梗词库（控制台「梗词库」页）：只看本地 state/memewiki/memes.db，不联网 ──

  on('GET', '/api/memewiki', ({ url, sendJson }) => {
    const q = url.searchParams.get('q') || '';
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    const out = listMemeWiki({ q, limit, offset });
    sendJson({ ok: true, total: out.total, items: out.items, limit, offset });
  });

  on('GET', '/api/memewiki/miss', ({ url, sendJson }) => {
    const days = Number(url.searchParams.get('days') || 14);
    sendJson({ ok: true, days, items: readMemeMiss(days, 50) });
  });

  on('POST', '/api/memewiki', async ({ readBody, sendJson }) => {
    const body = await readBody();
    if (String(body.action || '') === 'delete') {
      const out = removeMemeWiki(body.title);
      if (out.ok) log(`控制台：删除梗词条「${String(body.title || '')}」`);
      sendJson(out, out.ok ? 200 : 400);
      return;
    }
    const out = addMemeWiki({
      updateOnly: body.action === 'update',
      title: body.title,
      summary: body.summary,
      tags: body.tags,
      usage: body.usage,
      origin: body.origin,
      other: body.other,
      aliases: body.aliases,
      overwrite: body.overwrite === true,
    });
    if (out.ok && !out.existed) log(`控制台：新增梗词条「${String(body.title || '')}」`);
    sendJson(out, out.ok ? 200 : 400);
  });
}

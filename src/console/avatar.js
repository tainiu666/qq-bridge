export function registerAvatarRoutes(on, { fetch, AbortSignal }) {
  const cache = new Map();
  const cacheTtlMs = 7 * 24 * 60 * 60 * 1000;

  on('GET', '/api/avatar', async ({ url, res, SECURITY_HEADERS }) => {
    const qq = String(url.searchParams.get('qq') ?? '').trim();
    const requestedSize = Number(url.searchParams.get('s'));
    const size = [40, 100, 140, 640].includes(requestedSize) ? requestedSize : 100;
    if (!/^\d{5,12}$/.test(qq)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'qq 必须是 5-12 位数字' }));
      return;
    }

    const cacheKey = qq + ':' + size;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      res.writeHead(200, {
        'content-type': cached.type,
        'cache-control': 'public, max-age=86400',
        'x-content-type-options': 'nosniff'
      });
      res.end(cached.buffer);
      return;
    }

    try {
      const response = await fetch(`https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=${size}`, {
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) throw new Error('空响应');
      const type = String(response.headers.get('content-type') || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
      if (cache.size >= 500) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey) cache.delete(oldestKey);
      }
      cache.set(cacheKey, { buffer, type, at: Date.now() });
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'public, max-age=86400',
        'x-content-type-options': 'nosniff'
      });
      res.end(buffer);
    } catch (error) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '头像取不到：' + (error?.message ?? error) }));
    }
  });
}

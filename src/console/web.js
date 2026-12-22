
import crypto from 'node:crypto';
import { isXAccountHost, xAccountFetchEnabled } from '../x-policy.js';
import { atomicWriteJsonAsync } from '../config-store.js';

export function registerWebRoutes(on, deps) {
  const {
    normalizeConvKeyInput, agentTokenOk, modeAllowed, cfg, resolveCookiesFileFor, readPage,
    browseBackendForV2, path, STATE_DIR, log, validateFetchUrl, findBrowser, fs, defaultCookiesFileFor,
    siteProfileKeyV2, browseWithCookies, browseViaEgo, extractItems, itemsFromText, pairPlayUrls,
    douyinPlayCache,
  } = deps;

  on('POST', '/api/authorize/read', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const token = String(body.token ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!token || !agentTokenOk(key, token)) {
      // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
      // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
      // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
      sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
      return;
    }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    sendJson({ ok: true, key });
    return;
  });

  on('POST', '/api/web/read', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const target = String(body?.url ?? '').trim();
    if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
    const xAnonymous = isXAccountHost(target) && !xAccountFetchEnabled(cfg);
    const webCk = xAnonymous ? undefined : (body?.cookiesFile || (await resolveCookiesFileFor(target)).file || undefined);
    const result = await readPage(target, {
      maxChars: body?.maxChars,
      render: body?.render !== false,
      backend: xAnonymous ? 'native' : browseBackendForV2(target, cfg),
      profileDir: path.join(STATE_DIR, xAnonymous ? 'web-read-profile-anon' : 'web-read-profile'),
      cookiesFile: webCk
    });
    if (!result.ok) {
      log(`[web-read] 失败 ${target.slice(0, 140)}：${result.error || '未知错误'}`);
      sendJson({ ok: false, error: result.error || '抓取失败', via: result.via, note: result.note }, 502);
      return;
    }
    log(`[web-read] 成功 ${result.via}｜${result.chars} 字｜${target.slice(0, 140)}`);
    sendJson(result);
    return;
  });

  on('POST', '/api/web/browse', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const target = String(body?.url ?? '').trim();
    if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
    // 【2026-11-11 修·P1】qq_read_page 有内网拦截，qq_browse 没有 —— 群友一句「帮我刷刷这个地址」
    // 就能让她的真浏览器（带着登录态）去打开本机/内网服务，
    // 把页面正文甚至错误页读回来。这里补同样的判定：只放行公网 http(s)。
    {
      let host = '';
      try {
        const parsed = new URL(target);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          sendJson({ ok: false, error: '刷站只接受 HTTP 或 HTTPS 网页' }, 400); return;
        }
        host = parsed.hostname.toLowerCase();
      } catch {
        sendJson({ ok: false, error: '地址格式不对：' + target.slice(0, 80) }, 400); return;
      }
      // 【2026-11-18 修·P0】原来这里是纯字符串正则：localtest.me / 127.0.0.1.nip.io /
      // 十进制 2130706433 / [::ffff:127.0.0.1] 全绕过，而真浏览器还会自己再解析一次 DNS。
      // 换成 safe-fetch 的 IP 级判定（解析后逐个拒私有网段）。注意：真浏览器仍会跟随
      // 302 跳到内网，那需要请求拦截才能彻底封死，这里先把「直接给内网地址」这条路堵上。
      try {
        await validateFetchUrl(target);
      } catch (error) {
        sendJson({ ok: false, error: '不刷内网/本机地址：' + (error?.message ?? error) }, 400);
        return;
      }
    }
    const scrolls = Math.max(1, Math.min(20, Number(body?.scrolls) || 8));
    // 4 分钟内刚搜过同一个东西：直接把上次的结果给他，省得又去撞抖音的限流。
    const cacheKey = crypto.createHash('sha1').update(target + '|' + scrolls).digest('hex').slice(0, 16);
    const cacheFile = path.join(STATE_DIR, 'wb-cache', cacheKey + '.json');
    try {
      const c0 = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const ageMs = Date.now() - Number(c0.at || 0);
      const c0Items = Array.isArray(c0.items) ? c0.items : [];
      if (ageMs < 4 * 60 * 1000 && c0Items.some((x) => x.site === '抖音搜索')) {
        log(`[browse] 缓存命中（${Math.round(ageMs / 1000)}s 前搜的）｜${c0Items.length} 条`);
        sendJson({
          ok: true,
          url: c0.url,
          title: c0.title,
          secs: 0,
          injected: 0,
          textLen: 0,
          note: '刚搜过同一个关键词，直接给你几分钟前那批结果',
          cached: true,
          captcha: null,
          apiCount: 0,
          text: '',
          items: c0Items.slice(0, 120),
          shots: []
        });
        return;
      }
    } catch {}
    // 关键：profile 要按站点/账号复用，不能每次开一个全新的浏览器。
    // 实测「每次都换新 profile」会被抖音当成新设备 → 静默拦搜索结果（过码也没用）；
    // 复用同一个 profile 后第一次建信任，之后搜同一关键词 9~10 秒就出 19~20 条。
    const xAnonymous = isXAccountHost(target) && !xAccountFetchEnabled(cfg);
    const ckFile = xAnonymous ? null : (body?.cookiesFile || defaultCookiesFileFor(target));
    // 【2026-11-12 重构·profile 泛滥】原来 profileKey 取自 target URL 的最后一段：
    // 刷一个关键词、看一个视频就新建一个 wb-profile-*，每个约 1MB 且永不回收
    // （实测清出 15 个一次性 profile，名字还是 base64 乱码）。
    // 改成「按站点固定」：同一个站永远用同一个 profile，登录态复用，目录也不会再增长。
    const profileKey = xAnonymous ? 'anon-x' : siteProfileKeyV2(target);
    const profileDir = path.join(STATE_DIR, 'wb-profile-' + profileKey);
    // 【2026-11-12 修·抖音拖时间】实测抖音一次 browse 123.6 秒，比另外三个站加起来还长，
    // 整轮被它一家拖到 5 分钟。抖音不是慢在抓取，是慢在它自己的推荐流/滑块流程，
    // 给它单独设 90 秒上限：超时她就换站，比干等两分钟划算。
    const isDouyinTarget = /(^|\.)douyin\.com$/i.test((() => { try { return new URL(String(target)).hostname; } catch { return ''; } })());
    const baseTimeoutMs = Math.min(240000, Math.max(20000, Number(body?.timeoutMs) || 150000));
    const siteTimeoutMs = isDouyinTarget ? Math.min(baseTimeoutMs, 90000) : baseTimeoutMs;
    if (isDouyinTarget && siteTimeoutMs < baseTimeoutMs) log('[browse] 抖音单次限时 ' + Math.round(siteTimeoutMs / 1000) + 's（原 ' + Math.round(baseTimeoutMs / 1000) + 's）');
    const browseOpts = { cookiesFile: ckFile, profileDir, scrolls, profileUnique: false, screenshot: body?.screenshot !== false, timeoutMs: siteTimeoutMs };
    const browseBackend = xAnonymous ? 'native' : browseBackendForV2(target, cfg);
    // ego 不依赖本机 Chrome/Edge；只有要走 native（热身/回落）时才查找浏览器，避免在 ego 前强制要求 Chrome。
    let browser = null;
    let browserChecked = false;
    const getBrowser = () => {
      if (!browserChecked) {
        browserChecked = true;
        try { browser = findBrowser() || null; } catch { browser = null; }
      }
      return browser;
    };
    if (browseBackend !== 'ego' && !getBrowser()) {
      sendJson({ ok: false, error: '当前是 native 后端，但本机没找到可用的 Chrome/Edge，刷不了' }, 502);
      return;
    }
    // 这个 profile 还没在抖音眼里「正常浏览」过时，先回首页逛一圈攒点痕迹，
    // 否则第一次搜索多半被静默拦（过码也没用）。攒够了就记在 wb-trust-<key>.json 里，24 小时内不再热身。
    const trustFile = path.join(STATE_DIR, 'wb-trust-' + profileKey + '.json');
    let trustedAt = 0;
    try { trustedAt = Number(JSON.parse(fs.readFileSync(trustFile, 'utf8')).at) || 0; } catch {}
    // 只有真会静默拦人的风控站（抖音/小红书/微博）才值得先回首页攒痕迹；
    // 知乎这类站不需要，热身只会把 90 秒的预算翻倍成 150 秒。
    const needWarm = browseBackend !== 'ego' && /douyin\.com|xhs\.com|weibo\.com|xiaohongshu/i.test(target) && Date.now() - trustedAt > 24 * 3600 * 1000;
    if (needWarm && /^https?:\/\//i.test(target)) {
      try {
        const u = new URL(target);
        const home = u.origin + (/douyin\.com$/i.test(u.hostname) || /\.douyin\.com$/i.test(u.hostname) ? '/discover' : '/');
        await browseWithCookies(getBrowser(), home, { ...browseOpts, scrolls: 2, screenshot: false, timeoutMs: 60000 });
      } catch {}
    }
    let result = null;
    if (browseBackend === 'ego') {
      log('[browse] 后端=ego：' + String(target).slice(0, 120));
      try { result = await browseViaEgo(target, { timeoutMs: siteTimeoutMs, scrolls }); }
      catch (e) { result = { ok: false, error: 'ego 异常：' + (e && e.message ? e.message : e) }; }
      if (result && result.wall) log('[browse] ego 撞登录墙，回落 native（带 profile）：' + String(target).slice(0, 110));
      else if (!result || !result.ok) log('[browse] ego 未成，回落 native：' + String((result && result.error) || '').slice(0, 120));
    }
    if (!result || !result.ok || result.wall) {
      const nativeBrowser = getBrowser();
      if (!nativeBrowser) {
        const reason = result && result.wall
          ? 'ego 命中登录墙/验证页（不作为正文）'
          : (result && result.error ? `ego 未成：${String(result.error).slice(0, 100)}` : 'ego 未取到内容');
        const error = browseBackend === 'ego'
          ? `${reason}，且本机没找到可用的 Chrome/Edge，无法回落 native`
          : '本机没找到可用的 Chrome/Edge，native 后端不可用';
        log(`[browse] 失败 ${target.slice(0, 140)}：${error}`);
        sendJson({ ok: false, error }, 502);
        return;
      }
      result = await browseWithCookies(nativeBrowser, target, browseOpts);
    }
    if (!result.ok || result.wall) {
      const error = result.wall ? '页面命中登录墙/验证页（内容不作为正文）' : (result.error || '刷站失败');
      log(`[browse] 失败 ${target.slice(0, 140)}：${error}`);
      sendJson({ ok: false, error }, 502);
      return;
    }
    const shotDir = path.join(STATE_DIR, 'browse-shots');
    const shots = [];
    try {
      fs.mkdirSync(shotDir, { recursive: true });
      for (const b64 of result.shots || []) {
        const file = path.join(shotDir, 'browse-' + Date.now() + '-' + shots.length + '.jpg');
        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
        shots.push(file);
      }
    } catch (error) { log(`[browse] 截图落盘失败：${error?.message ?? error}`); }
    let items = extractItems(result.apis || []);
    if (items.length < 3 && Array.isArray(result.cards) && result.cards.length) {
      items = items.concat(result.cards.map((c) => ({ site: '页面卡片', title: String(c.text || ''), href: String(c.href || '') })));
    }
    if (items.length < 3) items = items.concat(itemsFromText(result.text));
    const isSearchUrl = /\/search(\/|\?|$)/i.test(String(result.url || ''));
    // 搜索页里热搜榜会占满返回条目的前面几十行：把搜索结果提到最前、热榜压到 20 条，
    // 否则模型和群里的人看到的全是热搜话题，看不到真正搜出来的视频。
    //
    // 【2026-11-11 改·像人一样逛】热榜只是「从哪个门进去」，不是内容本身。
    // 原来抖音首页返回 51 条热榜 + 10 条视频，清单里 83% 是榜单，她照着念自然只会聊热榜，
    // 根本不像人逛站。现在无论首页还是搜索页：热榜/热搜一律压到最多 10 条并排到最后，
    // 真内容（视频/笔记/帖子/热评）全部提到前面。
    if (items.length) {
      const isSearch = (x) => x.site === '抖音搜索';
      // 【2026-11-11 修·P1】原来只认 site 名里带「热榜/热搜」的条目。而 pickZhihu/pickBilibili/
      // pickTieba 产出的 site 恒为「知乎」「B站」「贴吧」—— 于是 qq_browse target=zhihu（落到 /hot）
      // 整页榜单被当成真内容排在最前，与「热榜只是入口、压到后面」的意图正好相反。
      // 现在同时按「URL 是不是那个站的热榜页」判定。
      const hotPageUrl = /\/hot\b|\/top\/summary|hot-lists|\/ranking\b|billboard|search\/square|\/paihang/i.test(String(result.url || target || ''));
      const isHot = (x) => /热榜|热搜/.test(String(x.site || '')) || (hotPageUrl && /^(知乎|B站|贴吧|微博)$/.test(String(x.site || '')));
      const hot = items.filter(isHot).slice(0, isSearchUrl ? 20 : 10);
      const real = items.filter((x) => !isHot(x));
      items = isSearchUrl
        ? real.filter(isSearch).concat(real.filter((x) => !isSearch(x)), hot)
        : real.concat(hot);
    }
    // 抖音刷到的视频顺手把无水印直链记进缓存：之后 qq_watch_video 看同一条几乎秒回，
    // 不用再为了一条视频重开一次浏览器。
    if (/douyin/i.test(String(result.url || '') + ' ' + target)) {
      try {
        const pairs = pairPlayUrls(result.apis || []);
        if (pairs.length) {
          douyinPlayCache.absorb(pairs);
          log(`[browse] 抖音直链缓存 +${pairs.length} 条（缓存共 ${douyinPlayCache.size()} 条）`);
        }
      } catch {}
    }
    // 结果缓存：抖音搜索接口按 IP/账号限流，刷几次就开始「静默拦截」（不弹滑块、直接给空）。
    // 命中缓存时优先给上次的真结果，别让群友干等一百秒看空气。
    const searchHits = items.filter((x) => x.site === '抖音搜索').length;
    let servedFromCache = false;
    let respNote = String(result.note || '');
    // 【2026-11-14 修·登录墙记忆】撞墙的站正文是空的，但 profile 目录照样存在，
    // 光看目录判断可用性是错的（微博实测就是这种）。这里落 .login-wall 标记，
    // 哪天刷成功了标记自动删掉，人工登录后无需清缓存。
    try {
      const wallFile = path.join(profileDir, '.login-wall');
      if (/登录墙/.test(respNote)) {
        fs.writeFileSync(wallFile, JSON.stringify({ at: Date.now(), key: profileKey, url: target }));
        log(`[browse] 记下登录墙 ${profileKey}：登录好再刷一次会自动解除`);
      } else if (items.length > 0 && fs.existsSync(wallFile)) {
        fs.rmSync(wallFile, { force: true });
        log(`[browse] ${profileKey} 登录墙已解除`);
      }
    } catch {}
    if (searchHits > 0) {
      // 真拿到了：更新缓存，并记「这个 profile 已经过审」，24 小时内不用再热身。
      const at = Date.now();
      const writes = await Promise.allSettled([
        atomicWriteJsonAsync(cacheFile, { at, url: result.url, title: result.title, items: items.slice(0, 120), text: String(result.text || '').slice(0, 6000) }),
        atomicWriteJsonAsync(trustFile, { at, key: profileKey })
      ]);
      if (writes.some(r => r.status === 'rejected')) log('[browse] 搜索缓存写入未全部成功，仍返回本次结果');
    } else if (isSearchUrl) {
      // 没拿到：看看缓存（30 分钟内）能不能顶上。
      try {
        const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        const cItems = Array.isArray(c.items) ? c.items : [];
        if (cItems.some((x) => x.site === '抖音搜索') && Date.now() - Number(c.at || 0) < 30 * 60 * 1000) {
          items = cItems;
          servedFromCache = true;
          const mins = Math.round((Date.now() - Number(c.at || 0)) / 60000);
          respNote = `抖音这会儿在静默限流（没弹验证），这是 ${mins} 分钟前搜的同一批结果，稍等几分钟再刷就是新的`;
        }
      } catch {}
    }
    log(`[browse] ${String(result.title).slice(0, 60)}｜${(result.apis || []).length} 接口｜${items.length} 条｜${shots.length} 图｜${result.secs ?? result.ms ?? '?'}s${servedFromCache ? '｜用缓存' : ''}`);
    sendJson({
      ok: true,
      url: result.url,
      title: result.title,
      secs: result.secs,
      injected: result.injected,
      textLen: result.textLen,
      note: respNote,
      cached: servedFromCache,
      captcha: result.captcha || null,
      apiCount: (result.apis || []).length,
      text: String((servedFromCache ? '' : result.text) || '').slice(0, 8000),
      items: items.slice(0, 120),
      // 这次是谁在干活：借用了用户自己的 Chrome（登录态原生），还是桥接自带的 headless。
      via: servedFromCache ? 'cache' : ((result && result.backend === 'ego') ? 'ego' : 'headless'),
      human: result.stats || null,
      shots
    });
    return;
  });
}

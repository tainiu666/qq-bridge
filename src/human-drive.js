// 人类输入驱动：把「打开就抓」改成「像人一样看」。
//
// 设计要点：
//   1. 纯 ESM、零依赖，既能被 bridge 进程 import，也能被 ego 的 Node 运行时
//      用 file:// 绝对路径 import（ego 脚本是独立进程，不能直接拿到 bridge 里的变量）。
//   2. 后端抽象成 driver：ego 用 page.mouse.*，native 用 CDP Input.*，行为层共用一套。
//   3. 分档：off（完全机器人）/ normal（轨迹+滚轮+阅读停留+偶发回滚）/ aggressive（额外点详情、返回）。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export { sleep };

export const LEVELS = { off: 0, normal: 1, aggressive: 2 };

/** 拟人档位：QQB_HUMAN_LEVEL=off|normal|aggressive（兼容旧的 QQB_HUMAN=0/1）。 */
export function humanLevel() {
  const raw = String(process.env.QQB_HUMAN_LEVEL || '').trim().toLowerCase();
  if (raw === 'off' || raw === '0') return 0;
  if (raw === 'aggressive' || raw === '2') return 2;
  if (raw === 'normal' || raw === '1') return 1;
  return String(process.env.QQB_HUMAN ?? '1') !== '0' ? 1 : 0;
}

/** 指数分布间隔（泊松过程），天然带长短停顿，比 rndInt 更像真人。 */
export function poissonGap(meanMs, minMs = 60) {
  const u = Math.random() || 1e-6;
  return clamp(Math.round(-Math.log(u) * meanMs), minMs, Math.round(meanMs * 6));
}

// 常见桌面分辨率加权。
const VIEWPORTS = [
  [1366, 768, 4], [1440, 900, 4], [1536, 864, 3], [1920, 1080, 2], [1600, 900, 1], [1680, 1050, 1]
];
export function pickViewport() {
  const total = VIEWPORTS.reduce((s, v) => s + v[2], 0);
  let n = Math.random() * total;
  for (const [w, h, weight] of VIEWPORTS) {
    n -= weight;
    if (n <= 0) return { width: w, height: h };
  }
  return { width: 1440, height: 900 };
}

// 反自动化指纹补丁：在页面脚本执行前注入。
export const STEALTH_SOURCE = [
  "Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true });",
  "try { Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] }); } catch (e) {}",
  // 不要覆写 plugins/languages：原生 Chrome 本来就对，改成数组反而被 sannysoft 判「PluginArray failed」。
  "try { const q = navigator.permissions && navigator.permissions.query; if (q) { navigator.permissions.query = (p) => p && p.name === 'notifications' ? Promise.resolve({ state: Notification.permission }) : q(p); } } catch (e) {}",
  "try { Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 }); } catch (e) {}",
  "try { Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 }); } catch (e) {}"
].join(String.fromCharCode(10));

/** ego 后端：page.mouse 原生插值 + 真滚轮。 */
export function egoDriver(page) {
  const pos = { x: rndInt(300, 900), y: rndInt(260, 620) };
  return {
    kind: 'ego',
    pos: () => ({ ...pos }),
    move: async (x, y, opts = {}) => {
      await page.mouse.move(x, y, { steps: opts.steps || 1, ...(opts.label ? { label: opts.label } : {}) });
      pos.x = x; pos.y = y;
    },
    click: async (x, y, opts = {}) => {
      await page.mouse.click(x, y, { button: 'left', delay: opts.delay || rndInt(40, 110), ...(opts.label ? { label: opts.label } : {}) });
      pos.x = x; pos.y = y;
    },
    wheel: async (dx, dy, opts = {}) => {
      // page.mouse.wheel 每次固定 ~6s（等滚动惯性），CDP 直发只需 ~2s，事件仍是真的 mouseWheel。
      await page.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pos.x, y: pos.y, deltaX: dx, deltaY: dy });
    },
    down: async () => { await page.mouse.down({ button: 'left' }); },
    up: async () => { await page.mouse.up({ button: 'left' }); },
    evaluate: (fn, arg) => page.evaluate(fn, arg),
    goBack: () => page.evaluate(() => { try { history.back(); return true; } catch (e) { return false; } }),
    addInitScript: (source) => page.cdp('Page.addScriptToEvaluateOnNewDocument', { source })
  };
}

/** native 后端：CDP Input.dispatchMouseEvent。send(method, params) 由调用方提供。 */
export function cdpDriver(send, opts = {}) {
  const pos = { x: rndInt(300, 900), y: rndInt(260, 620) };
  const viewport = opts.viewport || { width: 1440, height: 900 };
  return {
    kind: 'cdp',
    viewport,
    pos: () => ({ ...pos }),
    move: async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      pos.x = x; pos.y = y;
    },
    click: async (x, y, opts2 = {}) => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(opts2.delay || rndInt(40, 110));
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      pos.x = x; pos.y = y;
    },
    wheel: async (dx, dy) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pos.x, y: pos.y, deltaX: dx, deltaY: dy });
    },
    down: async () => { await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 }); },
    up: async () => { await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 }); },
    evaluate: async (fn) => {
      const r = await send('Runtime.evaluate', { expression: '(' + fn.toString() + ')()', returnByValue: true, awaitPromise: true });
      return r && r.result ? r.result.value : null;
    },
    goBack: async () => { await send('Runtime.evaluate', { expression: 'history.back()' }); return true; },
    addInitScript: async (source) => { await send('Page.addScriptToEvaluateOnNewDocument', { source }); }
  };
}

/** 二次贝塞尔（起止 + 控制点偏离直线），模拟手腕弧线。 */
function bezierPath(from, to, steps) {
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const bend = clamp(dist * rnd(0.06, 0.18), 8, 90) * (Math.random() < 0.5 ? -1 : 1);
  const cx = mx + (-dy / dist) * bend;
  const cy = my + (dx / dist) * bend;
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * cx + e * e * to.x;
    const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * cy + e * e * to.y;
    pts.push({ x: Math.round(x), y: Math.round(y) });
  }
  return pts;
}

/** 光标沿弧线移动，中途速度不均。 */
export async function humanMove(drv, to, opts = {}) {
  // ego 的 move 带 steps 时是原生插值，但每步约 0.8s；所以「一次调用 + 3~6 步」是速度与观感的最优折中。
  const from = drv.pos();
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = opts.steps || clamp(Math.round(dist / 260), 3, 6);
  await drv.move(to.x + rndInt(-2, 2), to.y + rndInt(-2, 2), { steps });
  await sleep(poissonGap(70, 25));
  return steps;
}

/** 移动 → hover 停顿 → 按下 → 松开。 */
export async function humanClick(drv, to, opts = {}) {
  await humanMove(drv, to, opts);
  await sleep(rndInt(80, 260));
  await drv.down();
  await sleep(rndInt(40, 110));
  await drv.up();
  await sleep(poissonGap(220, 80));
}

/** 一次滚轮动作：先把手放到内容区，再连发几段短增量（带惯性尾巴）。 */
export async function humanWheel(drv, opts = {}) {
  const vp = drv.viewport || { width: 1440, height: 900 };
  const anchor = opts.anchor || {
    x: rndInt(Math.round(vp.width * 0.25), Math.round(vp.width * 0.65)),
    y: rndInt(Math.round(vp.height * 0.3), Math.round(vp.height * 0.7))
  };
  // 锚点只在本次会话第一次滚轮时移动（每次移动约 1-5s，重复移动是纯浪费）。
  if (!drv.__anchorSet && Math.random() < 0.6) { await humanMove(drv, anchor, { steps: 3 }); drv.__anchorSet = true; }
  const screens = clamp(Number(opts.screens) || 1, 0.3, 4);
  // 单次 wheel 约 2s，所以一屏最多两次：一次主滚 + 一次小幅补滚（30% 概率）。
  const dir = opts.dir === -1 ? -1 : 1;
  let turns = 0;
  await drv.wheel(0, dir * Math.round(rnd(280, 460) * screens));
  turns++;
  await sleep(rndInt(120, 300));
  if (Math.random() < 0.15) {
    await drv.wheel(0, dir * rndInt(60, 160));
    turns++;
  }
  await sleep(poissonGap(260, 80));
  return turns;
}

/** 阅读停留：按可视文字量估时，30% 概率先回滚一点再看。 */
export async function humanRead(drv, opts = {}) {
  const chars = Number(opts.chars) || 600;
  const cap = Number(opts.capMs) || 1800;
  let ms = clamp(Math.round((chars / 100) * rnd(0.6, 1.4) * 1000), 1000, cap);
  if (opts.jitter !== false && Math.random() < 0.15) {
    await drv.wheel(0, -rndInt(40, 120));
    await sleep(rndInt(150, 400));
    await drv.wheel(0, rndInt(60, 160));
    ms += rndInt(150, 400);
  }
  await sleep(ms);
  return ms;
}

/** 取可视区内的条目坐标（供 hover / 点详情用）。 */
export async function visibleTargets(drv, limit = 12) {
  try {
    const list = await drv.evaluate(() => {
      const out = [];
      const els = Array.from(document.querySelectorAll('a[href], [role="link"], article, [data-e2e]'));
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (!r || r.width < 60 || r.height < 20) continue;
        if (r.top < 60 || r.bottom > window.innerHeight - 20) continue;
        out.push({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: (el.innerText || '').trim().slice(0, 40) });
        if (out.length >= 12) break;
      }
      return out;
    });
    return Array.isArray(list) ? list.slice(0, limit) : [];
  } catch { return []; }
}

/** 滚动会话：滚一屏 → 看一会儿 → 偶发回滚 → 偶发 hover 条目。 */
export async function humanScrollSession(drv, opts = {}) {
  const screens = clamp(Number(opts.screens) || 2, 1, 6);
  const charsPerScreen = Number(opts.charsPerScreen) || 500;
  const stats = { wheels: 0, dwellMs: 0, hovers: 0, backScrolls: 0 };
  for (let s = 0; s < screens; s++) {
    stats.wheels += await humanWheel(drv, { screens: 1 });
    stats.dwellMs += await humanRead(drv, { chars: charsPerScreen });
    if (Math.random() < 0.1) {
      stats.backScrolls++;
      await humanWheel(drv, { screens: rnd(0.3, 0.8), dir: -1 });
      await sleep(poissonGap(500, 200));
    }
    if (Math.random() < 0.15) {
      const targets = await visibleTargets(drv, 8);
      if (targets.length) {
        const t = targets[rndInt(0, targets.length - 1)];
        await humanMove(drv, { x: t.x, y: t.y }, { steps: rndInt(8, 14) });
        await sleep(rndInt(180, 600));
        stats.hovers++;
      }
    }
  }
  return stats;
}

/** 回到页首：反向滚 + 少量停顿（真人不会瞬间跳回）。 */
export async function humanScrollTop(drv) {
  await drv.wheel(0, -rndInt(600, 1200));
  await sleep(rndInt(120, 280));
  try { await drv.evaluate(() => { try { window.scrollTo(0, 0); } catch (e) {} }); } catch {}
  await sleep(rndInt(200, 450));
}

/**
 * 完整剧本：进场 → 随便看几眼 → 滚着看 → （aggressive）点一条详情读完再返回 → 回顶。
 * 返回动作统计，供 qq_browse 响应与日志判断「这次像不像人」。
 */
export async function humanizePage(drv, opts = {}) {
  const level = Number.isFinite(opts.level) ? opts.level : humanLevel();
  const stats = { level, moves: 0, clicks: 0, wheels: 0, dwellMs: 0, hovers: 0, backScrolls: 0, details: 0 };
  if (level <= 0) return stats;
  await sleep(poissonGap(level === 2 ? 900 : 650, 250));
  const vp = drv.viewport || { width: 1440, height: 900 };
  for (let i = 0; i < rndInt(1, 2); i++) {
    const pt = { x: rndInt(120, vp.width - 120), y: rndInt(140, Math.round(vp.height * 0.75)) };
    stats.moves += await humanMove(drv, pt);
    await sleep(poissonGap(220, 70));
  }
  stats.dwellMs += await humanRead(drv, { chars: opts.firstReadChars || 250 });
  const scrollStats = await humanScrollSession(drv, { screens: opts.screens || 2, charsPerScreen: opts.charsPerScreen || 500 });
  stats.wheels += scrollStats.wheels;
  stats.dwellMs += scrollStats.dwellMs;
  stats.hovers += scrollStats.hovers;
  stats.backScrolls += scrollStats.backScrolls;
  if (opts.detail !== false && level >= 2) {
    const targets = await visibleTargets(drv, 10);
    if (targets.length) {
      const t = targets[rndInt(0, targets.length - 1)];
      await humanClick(drv, { x: t.x, y: t.y }, { label: '打开一条详情' });
      stats.clicks++;
      stats.details++;
      await sleep(poissonGap(1600, 600));
      stats.dwellMs += await humanRead(drv, { chars: 700, capMs: 4500 });
      await humanScrollSession(drv, { screens: 1, charsPerScreen: 500 });
      try { await drv.goBack(); } catch {}
      await sleep(poissonGap(1200, 500));
    }
  }
  await humanScrollTop(drv);
  return stats;
}

export default { humanLevel, poissonGap, pickViewport, egoDriver, cdpDriver, humanMove, humanClick, humanWheel, humanRead, humanScrollSession, humanScrollTop, humanizePage, visibleTargets, STEALTH_SOURCE };

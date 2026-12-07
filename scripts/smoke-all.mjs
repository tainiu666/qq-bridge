#!/usr/bin/env node
// smoke-all.mjs — 功能性冒烟：真的去拿数据，不是探活。
// 每项输出 ok/cause，cause 分类：协议变了 / 缺登录 / 配额 / 服务没开 / 网络 / 参数错
// 用法: node scripts/smoke-all.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { return {}; } })();
const rows = [];
const rec = (group, name, ok, detail, cause) => rows.push({ group, name, ok, detail: String(detail ?? '').slice(0, 110), cause: cause || (ok ? '' : '未知') });

async function http(url, opt = {}, ms = 15000) {
  const s = Date.now();
  // GET 走统一客户端（境外自动代理、境内直连），避免系统代理/TUN 切换时验收脚本误报"网络"。
  // 带 method/body 的（AniList 的 POST JSON）仍走裸 fetch：httpPost 只做 multipart。
  if (!opt.method || opt.method === 'GET') {
    try {
      const { httpRequest } = await import('../src/http-client.js');
      const r = await httpRequest(url, { headers: opt.headers || {}, timeoutMs: ms });
      return { ok: r.ok, status: r.status, body: r.body, ms: r.ms || (Date.now() - s), via: r.mode + '/' + r.via };
    } catch { /* 落到裸 fetch */ }
  }
  try {
    const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
    const body = await r.text();
    return { ok: r.ok, status: r.status, body, ms: Date.now() - s };
  } catch (e) { return { ok: false, status: 0, body: '', ms: Date.now() - s, err: (e?.cause?.code || e?.code || '') + ' ' + String(e?.message ?? e) }; }
}
const j = (b) => { try { return JSON.parse(b); } catch { return null; } };
function classify(r, { needsLogin = false } = {}) {
  if (r.status === 401 || r.status === 403) return needsLogin ? '缺登录' : '被拒/反爬';
  if (r.status === 402) return '配额';
  if (r.status === 404) return '协议变了(404)';
  if (r.status === 0) return '网络';
  if (r.status >= 500) return '上游故障';
  return '未知';
}

// ── 1. 本地服务 ────────────────────────────────────────────────
async function infra() {
  // 桥接自身
  const st = await http('http://127.0.0.1:3100/api/status', { headers: { 'x-console-token': (() => { try { return fs.readFileSync(path.join(ROOT, 'state/console-token'), 'utf8').trim(); } catch { return ''; } })() } });
  rec('本地服务', '桥接 3100 /api/status', st.ok, st.ok ? 'HTTP ' + st.status + ' ' + st.ms + 'ms' : (st.err || 'HTTP ' + st.status), classify(st.status0 ?? st));
  // SnowLuma 网关
  const tok = String(cfg.snowluma?.accessToken || '');
  const gw = await http('http://127.0.0.1:3000/get_login_info', { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: '{}' });
  const gwj = j(gw.body);
  const gwOk = gw.status === 200 && gwj?.retcode === 0;
  rec('本地服务', 'SnowLuma 网关 get_login_info', gwOk, gwOk ? 'QQ ' + (gwj?.data?.user_id ?? '?') + ' 在线' : (gw.status === 401 ? 'token 失效' : 'HTTP ' + gw.status), gwOk ? '' : (gw.status === 401 ? '缺登录(token过期)' : '服务没开'));
  // ComfyUI
  const comfy = await http('http://127.0.0.1:8188/system_stats', {}, 6000);
  rec('本地服务', 'ComfyUI 8188 出图', comfy.ok, comfy.ok ? 'HTTP 200' : (comfy.err || 'HTTP ' + comfy.status), comfy.ok ? '' : '服务没开');
  // GSV
  const gsv = await http('http://127.0.0.1:15080/docs', {}, 6000);
  rec('本地服务', 'GSV 15080 语音克隆', gsv.ok, gsv.ok ? 'HTTP 200' : (gsv.err || 'HTTP ' + gsv.status), gsv.ok ? '' : '服务没开');
}

// ── 2. 音乐源（唱歌/找歌）────────────────────────────────────┐
async function music() {
  const q = encodeURIComponent('晴天');
  const kugou = await http('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + q + '&page=1&pagesize=5', { headers: { referer: 'https://www.kugou.com/' } });
  rec('音乐源', '酷狗搜索', (j(kugou.body)?.data?.info || []).length > 0, '命中 ' + (j(kugou.body)?.data?.info || []).length, classify(kugou));
  const ne = await http('https://music.163.com/api/search/get?s=' + q + '&type=1&limit=5', { headers: { 'user-agent': UA, referer: 'https://music.163.com/' } });
  const neN = (j(ne.body)?.result?.songs || []).length;
  rec('音乐源', '网易云搜索', neN > 0, '命中 ' + neN, classify(ne));
  const qq = await http('https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=' + q + '&format=json&n=5', { headers: { 'user-agent': UA, referer: 'https://y.qq.com/' } });
  const qqN = (j((qq.body || '').replace(/^callback\(|\)$/g, ''))?.data?.song?.list || []).length;
  rec('音乐源', 'QQ音乐搜索', qqN > 0, '命中 ' + qqN, classify(qq));
}

// ── 3. 识图/反查 ──────────────────────────────────────────────
async function lookup() {
  const IMG = 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/47/PNG_transparency_demonstration_1.png/280px-PNG_transparency_demonstration_1.png';
  const ya = await http('https://yandex.ru/images/search?rpt=imageview&url=' + encodeURIComponent(IMG), { headers: { 'user-agent': UA, accept: 'text/html' } }, 20000);
  // 【2026-11-11 改】不再各自探活，直接跑产品里真正的多源链路 —— 探活通过但功能坏掉
  // 正是上一轮漏掉 Yandex 的根本原因。这里要的是「链路能不能给出结果」。
  try {
    const { lookupImage } = await import('../src/image-lookup.js');
    const r = await lookupImage(IMG);
    const legs = (r.attempts || []).map((a) => a.source + (a.ok ? '✅' : '❌')).join('→') || '-';
    const vd = r.verdict || null;
    rec('识图反查', '以图搜图(多源)', r.ok,
      'via=' + (r.via || '-') + ' 站点=' + (r.sites || []).length + ' 同图=' + (r.dups || []).length + ' 结论=' + ((vd && vd.name) || '(无)') + ' 投票=' + ((r.topNames || []).length) + ' [' + legs + '] ' + (r.totalMs || 0) + 'ms',
      r.ok ? '' : '全源失败');
    // 【2026-11-14 加】结论字段是「认得出人」的交付物，缺了就等于还停在原料层。
    rec('识图反查', '结论字段 verdict', Boolean(vd && typeof vd.confidence === 'number'),
      'confidence=' + (vd ? vd.confidence : '-') + ' kind=' + ((vd && vd.kind) || '-'), '缺 verdict');
    // 2026-11-15 新增两条快路：能力型用例（探活通过但功能坏掉要能红）
    try {
      const { saucenaoSearch } = await import('../src/reverse-engines.js');
      const s = await saucenaoSearch('refs/1769.png', { minSimilarity: 30 });
      rec('识图反查', 'SauceNAO 出处引擎', s.ok,
        '结果=' + (s.results || []).length + ' 最佳=' + ((s.best && (s.best.artist || s.best.title)) || '-') + ' ' + s.ms + 'ms',
        s.error || '无结果');
    } catch (e) { rec('识图反查', 'SauceNAO 出处引擎', false, String(e?.message ?? e).slice(0, 60), '异常'); }
    try {
      const { xSearchUsersApi } = await import('../src/x-api.js');
      const u = await xSearchUsersApi('水淼');
      rec('识图反查', 'X 接口认账号(typeahead)', u.ok,
        'users=' + (u.users || []).length + ' ' + u.ms + 'ms' + ((u.users || [])[0] ? ' 首位=@' + u.users[0].handle : ''),
        u.error || '无结果');
    } catch (e) { rec('识图反查', 'X 接口认账号(typeahead)', false, String(e?.message ?? e).slice(0, 60), '异常'); }
    // 【2026-11-15 加】统一 HTTP 客户端与可用性档案：前者保证「被指纹拦还能换 curl 活下来」，
    // 后者保证「坏源别每轮重复白等」。两条都是能力型用例，不能只探活。
    try {
      const { httpBuffer, netStatusSnapshot } = await import('../src/http-client.js');
      const buf = await httpBuffer('https://pbs.twimg.com/media/HOU19asagAAEF67?format=jpg&name=240x240', { timeoutMs: 9000 });
      // 【2026-11-14 加】patch 完整性闸：DSH 保存设置会整份重写 cordis.patch.yml，
      // 把不认识的条目静默丢掉（19:54 那次丢了 4 个 MCP 块 + agent-preset-registry，
      // 群聊和私聊两条会话同时回落到默认预设，工具整片 unknown tool）。
      try {
        const { spawnSync } = await import('node:child_process');
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const r = spawnSync(process.execPath, ['scripts/repair-dsh-patch.mjs', 'desktop', '--check', '--json'], { cwd: root, encoding: 'utf8', timeout: 30000 });
        let parsed = null;
        for (const L of String(r.stdout || '').trim().split('\n').filter(Boolean)) {
          try { const j = JSON.parse(L); if (j && j.patch) parsed = j; } catch { /* 非 JSON 行 */ }
        }
        const miss = parsed ? parsed.missing.length : -1;
        rec('DSH 配置', 'patch 条目完整', Boolean(parsed) && miss === 0,
          parsed ? ('条目=' + parsed.entries + ' 缺失=' + miss + (parsed.missing.length ? '→' + parsed.missing.join(',') : '')) : '体检没返回结果',
          'cordis.patch.yml 被重写丢了条目，跑 npm run dsh:repair 补回');
      } catch (e) { rec('DSH 配置', 'patch 条目完整', false, String(e?.message ?? e).slice(0, 60), '异常'); }
      // 【2026-11-14 加】preset 解析闸：registry 没了或 preset 补丁坏了，QQ 会话就没有 MCP 工具。
      try {
        const { readFileSync } = await import('node:fs');
        const yamlMod = await import('js-yaml');
        const yamlLib = yamlMod.default ?? yamlMod;
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const g = yamlLib.load(readFileSync('C:/Users/TaiNiu/.dsh/profiles/desktop/cordis.patch.yml', 'utf8'));
        const hasRegistry = (g || []).some((o) => o && o.id === 'agent-preset-registry');
        const p = yamlLib.load(readFileSync(path.join(root, 'plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml'), 'utf8'));
        const plugins = (p && p[0] && p[0].insert && p[0].insert[0] && p[0].insert[0].config && p[0].insert[0].config.plugins) || [];
        const mcpCount = plugins.filter((x) => String((x && x.name) || '').includes('mcp-client') && !(x && x.config && x.config.disabled)).length;
        rec('DSH 配置', 'QQ preset 可用', hasRegistry && mcpCount === 4,
          'registry=' + hasRegistry + ' preset启用MCP=' + mcpCount + '/4',
          'registry 缺失或 preset 里 MCP 被禁/丢失，QQ 会话会整片 unknown tool');
      } catch (e) { rec('DSH 配置', 'QQ preset 可用', false, String(e?.message ?? e).slice(0, 60), '异常'); }
      // 【2026-11-15 加】群聊工具面自检：直接按 MCP 协议握手四个服务，工具数为 0 就是断了。
      // 起因：cordis.patch.yml 被 GUI 重写后 MCP 块丢失，QQ 会话整片 unknown tool，群里才发现。
      try {
        const { spawn } = await import('node:child_process');
        const servers = ['mcp-snowluma-safe', 'mcp-host-server', 'mcp-web-search-safe', 'mcp-refs'];
        const counts = [];
        for (const s of servers) {
          const n = await new Promise((resolve) => {
            const c = spawn(process.execPath, ['src/' + s + '.js'], { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') });
            let out = '';
            c.stdout.on('data', (d) => { out += d; });
            c.stderr.on('data', () => {});
            const send = (o) => { try { c.stdin.write(JSON.stringify(o) + '\n'); } catch { /* 已退 */ } };
            send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
            setTimeout(() => send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), 800);
            setTimeout(() => {
              try { c.kill('SIGKILL'); } catch { /* 已退 */ }
              let num = 0;
              for (const L of out.split('\n').filter(Boolean)) {
                try { const j = JSON.parse(L); if (j.result && j.result.tools) num = j.result.tools.length; } catch { /* 非 JSON */ }
              }
              resolve(num);
            }, 7000);
          });
          counts.push(s.replace('mcp-', '') + '=' + n);
        }
        const total = counts.reduce((a, x) => a + Number(x.split('=')[1]), 0);
        rec('群聊工具', 'MCP 四服务握手', total > 0 && counts.every((x) => Number(x.split('=')[1]) > 0), counts.join(' '), '有服务没有工具（MCP 未拉起或脚本崩了）');
      } catch (e) { rec('群聊工具', 'MCP 四服务握手', false, String(e?.message ?? e).slice(0, 60), '异常'); }
      rec('识图反查', '统一客户端(图片二进制)', Boolean(buf.ok && buf.buffer && buf.buffer.length > 2000),
        'via=' + buf.via + '/' + buf.mode + ' ' + (buf.buffer ? buf.buffer.length + 'B' : '-') + ' ' + buf.ms + 'ms', buf.error || '下载失败');
      const snap = netStatusSnapshot();
      rec('识图反查', '可用性档案(net-status)', Object.keys(snap || {}).length > 0,
        '源数=' + Object.keys(snap || {}).length, 'state/net-status.json 为空（先跑 npm run net:doctor）');
      // 分流铁律：境内源（百度）绝不能被绕去代理 —— 实测直连 0.1s / 代理 1.2s，绕出去反而慢 10 倍还会被风控。
      // 这里不断言境外必须走代理（用户可能开 TUN 让直连也通），只断言境内不被误路由。
      const { httpRequest } = await import('../src/http-client.js');
      const bd = await httpRequest('https://www.baidu.com/', { timeoutMs: 8000 });
      const g = await httpRequest('https://www.google.com/', { timeoutMs: 8000 });
      rec('识图反查', '出站直连(境内+境外)', bd.ok && g.ok,
        '百度 ' + bd.status + ' ' + bd.ms + 'ms，Google ' + g.status + ' ' + g.ms + 'ms', '有源不可达');
    } catch (e) { rec('识图反查', '统一客户端/可用性档案', false, String(e?.message ?? e).slice(0, 60), '异常'); }
  } catch (e) { rec('识图反查', '以图搜图(多源)', false, String(e?.message ?? e).slice(0, 60), '异常'); }
  try {
    const { imageLookup } = await import('../src/lookup.js');
    const r = await imageLookup({ url: IMG });
    rec('识图反查', '动漫截图(trace.moe+回退)', true,
      'provider=' + (r.provider || 'trace.moe') + ' 站点=' + (r.sites?.length ?? 0));
  } catch (e) { rec('识图反查', '动漫截图(trace.moe+回退)', false, String(e?.message ?? e).slice(0, 70), '额度/网络'); }
  // 【2026-11-11 改】判据从「state/cookies/X.txt 在不在」换成「共享 X profile 里有没有
  // auth_token/ct0」—— xSearch 现在复用 qq_browse 的 state/wb-profile-x，
  // 那份才是真登录过的；X.txt 那条老路早就没在用了，拿它当判据会假红。
  let xAuthed = false; let xDetail = 'state/wb-profile-x 无登录态';
  try {
    const ckPath = path.join(ROOT, 'state/wb-profile-x/Default/Network/Cookies');
    if (fs.existsSync(ckPath)) {
      const tmpCk = path.join(ROOT, 'state/_smoke-ck.db');
      fs.copyFileSync(ckPath, tmpCk);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(tmpCk, { readOnly: true });
      const n = Number(db.prepare("SELECT COUNT(*) AS n FROM cookies WHERE name IN ('auth_token','ct0')").get().n);
      db.close(); fs.rmSync(tmpCk, { force: true });
      xAuthed = n >= 2;
      xDetail = xAuthed ? 'auth_token+ct0 就位' : '只有访客态（缺 auth_token）';
    }
  } catch (e) { xDetail = '读取失败 ' + String(e?.message ?? e).slice(0, 40); }
  rec('识图反查', 'X 推文搜索(找coser)', xAuthed, xDetail, xAuthed ? '' : '缺登录');
}

// ── 4. 刷站/热榜 ──────────────────────────────────────────────
async function feeds() {
  // 每个站必须用它自己的 referer：微博只认 referer=weibo.com（用百度当 referer 会返回空），
  // 贴吧/百度热搜认百度，B站认 bilibili.com。统一写死一个 referer 会造出假失败。
  const cases = [
    ['B站热搜', 'https://s.search.bilibili.com/main/hotword?limit=10', 'https://www.bilibili.com/', (b) => (j(b)?.list || []).length],
    ['微博热搜', 'https://weibo.com/ajax/side/hotSearch', 'https://weibo.com/', (b) => (j(b)?.data?.realtime || []).length],
    ['百度热搜', 'https://top.baidu.com/api/board?platform=wise&tab=realtime', 'https://top.baidu.com/', (b) => (j(b)?.data?.cards || []).reduce((s, c) => s + (c?.content?.length || 0), 0)],
    ['抖音热榜', 'https://www.douyin.com/aweme/v1/web/hot/search/list/', 'https://www.douyin.com/', (b) => (j(b)?.data?.word_list || []).length],
    ['贴吧热榜', 'https://tieba.baidu.com/hottopic/browse/topicList', 'https://tieba.baidu.com/', (b) => (j(b)?.data?.bang_topic?.topic_list || []).length]
  ];
  for (const [name, url, ref, cnt] of cases) {
    const r = await http(url, { headers: { 'user-agent': UA, referer: ref } });
    let n = 0; try { n = cnt(r.body); } catch {}
    rec('刷站热榜', name, n > 0, '条目 ' + n, n > 0 ? '' : classify(r));
  }
}

// ── 5. 知识/图片/下载源 ───────────────────────────────────────
async function knowledge() {
  const al = await http('https://graphql.anilist.co', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query{Character(search:"Furina"){name{full}}}' }) });
  rec('知识与下载', 'AniList 角色查询', (j(al.body)?.data?.Character?.name?.full || '') !== '', j(al.body)?.data?.Character?.name?.full || '无结果', classify(al));
  const mg = await http('https://zh.moegirl.org.cn/api.php?action=query&titles=' + encodeURIComponent('初音未来') + '&format=json&prop=extracts&explaintext=1', { headers: { 'user-agent': UA } });
  rec('知识与下载', '萌娘百科 API', mg.body.length > 2000, mg.body.length + 'B', classify(mg));
  const hf = await http('https://hf-mirror.com/', { headers: { 'user-agent': UA } });
  rec('知识与下载', 'hf-mirror 模型镜像', hf.ok, 'HTTP ' + hf.status, classify(hf));
  const ms = await http('https://www.modelscope.cn/models/AI-ModelScope/stable-diffusion-v1-5/resolve/master/README.md', { headers: { 'user-agent': UA } });
  rec('知识与下载', '魔搭 resolve 下载', ms.body.length > 1000, ms.body.length + 'B', classify(ms));
  // 【2026-11-14 改】原来直连 cn.bing.com（现在 403），改成跑产品真正的取图链路
  // —— 探活通过但功能坏掉，正是这套 smoke 当年漏掉 Yandex 的教训。
  try {
    const { bingImageSearch } = await import('../src/image-lookup.js');
    const bi = await bingImageSearch('猫', { count: 10 });
    rec('知识与下载', 'Bing 图片搜索', (bi.images || []).length > 0, '图片 ' + (bi.images || []).length + ' host=' + (bi.host || '-'), bi.ok ? '' : (bi.error || '无结果'));
  } catch (e) { rec('知识与下载', 'Bing 图片搜索', false, String(e?.message ?? e).slice(0, 60), '异常'); }
}

// ── 6. 本地模块（纯函数/存储）────────────────────────────────
async function localModules() {
  try {
    const m = await import('file://' + path.join(ROOT, 'src/meme-wiki.js').replace(/\\/g, '/'));
    const n = m.countMemeWiki();
    rec('本地模块', '梗百科 SQLite', m.memeWikiReady() && n > 6000, n + ' 条', n > 6000 ? '' : '数据异常');
  } catch (e) { rec('本地模块', '梗百科 SQLite', false, e.message, '模块加载失败'); }
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src/song-source.js'), 'utf8');
    const re = eval((src.match(/const BAD_TITLE = (\/[^;\n]+\/i);/) || [])[1]);
    const bad = re.test('翻唱版') && !re.test('Alive') && !re.test('Oliver');
    rec('本地模块', '找歌坏标题过滤', bad, bad ? '误杀已消除' : '仍误杀', bad ? '' : '规则错');
  } catch (e) { rec('本地模块', '找歌坏标题过滤', false, e.message, '模块加载失败'); }
  try {
    const mn = await import('file://' + path.join(ROOT, 'src/media-normalize.js').replace(/\\/g, '/'));
    rec('本地模块', '图片规范化', typeof mn.normalizeImageForModel === 'function', '导出正常', '');
  } catch (e) { rec('本地模块', '图片规范化', false, e.message, '模块加载失败'); }
}

await infra(); await music(); await lookup(); await feeds(); await knowledge(); await localModules();

// ── 报告 ─────────────────────────────────────────────────────
const okN = rows.filter((r) => r.ok).length;
const bad = rows.filter((r) => !r.ok);
console.log('\n' + '='.repeat(96));
console.log('功能性冒烟报告  ' + new Date().toLocaleString('zh-CN'));
console.log('='.repeat(96));
let lastGroup = '';
for (const r of rows) {
  if (r.group !== lastGroup) { console.log('\n【' + r.group + '】'); lastGroup = r.group; }
  console.log('  ' + (r.ok ? '✅' : '❌') + ' ' + r.name.padEnd(26) + r.detail + (r.ok ? '' : '   ← ' + r.cause));
}
console.log('\n' + '-'.repeat(96));
console.log('合计 ' + rows.length + ' 项：通过 ' + okN + '，失败 ' + bad.length);
if (bad.length) {
  const byCause = {};
  for (const b of bad) byCause[b.cause] = (byCause[b.cause] || 0) + 1;
  console.log('失败分类：' + Object.entries(byCause).map(([k, v]) => k + '×' + v).join('  '));
}
console.log('='.repeat(96) + '\n');
process.exit(bad.length ? 1 : 0);

// ── LoRA 清单端点（MCP qq_list_loras 走这里）──────────────────────────
// 让模型自己知道"现在装了哪些角色 LoRA、触发词是什么"，不用每次等人接线。
// 直接读 safetensors 头里的训练元数据（ss_output_name / ss_tag_frequency）。
// 同一角色可能有多条：用训练标签里的角色 tag 分组，附启发式评分 + 人工排名（state/lora-rank.json）。
export function registerLorasRoutes(on, deps) {
  const {
    cfg, fs, path, STATE_DIR, log
  } = deps;
  let listCache = null;
  // 目录优先级与 tools/lora_watch.py 一致：cfg.loraDir > cfg.imageGen.loraDir > 默认
  const resolveLoraDir = () => cfg.loraDir || cfg.imageGen?.loraDir || 'F:/Comfy-Desktop/ComfyUI-Shared/models/loras';

  const scans = new Map();
  let generation = 0;
  on('GET', '/api/loras/list', async ({ sendJson }) => {
    const dir = resolveLoraDir();
    let pending = scans.get(dir);
    if (!pending) {
      pending = scan(dir, generation);
      scans.set(dir, pending);
    }
    try {
      sendJson(await pending);
    } catch (error) {
      sendJson({ ok: false, error: '读取 LoRA 目录失败：' + (error?.message || error) }, 500);
    } finally {
      if (scans.get(dir) === pending) scans.delete(dir);
    }
  });

  async function scan(loraDir, version) {
    const GENERIC_TAGS = new Set(['1girl', 'solo', 'long hair', 'breasts', 'looking at viewer', 'smile', 'bangs', 'large breasts', 'blush', 'navel', 'nipples', 'nude', 'pussy', 'dress', 'hair ornament', 'jewelry', 'blue eyes', 'red eyes', 'purple eyes', 'brown hair', 'blonde hair', 'grey hair', 'pink hair', 'purple hair', 'white dress', 'masterpiece']);
    {
      // 【2026-11-30】LoRA 已按「角色/作品」「非角色/用途」分子目录存放，
      // 只 readdir 一层会让模型只看得到顶层文件、子目录里的一条都看不见。
      // 递归收集，file 保留相对路径（ComfyUI 的 lora_name 就是这个形式），
      // cn/人工排名仍按 basename 查表。
      const walkLoras = async (dir, prefix = '') => {
        const out = [];
        let ents = [];
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
        for (const e of ents) {
          // 必须用系统分隔符：ComfyUI 的 lora_name 在 Windows 上是「角色\鸣潮\x.safetensors」，
          // 用正斜杠拼出来的名字传给 comfy_draw 会报 "Value not in list"。
          const rel = prefix ? prefix + path.sep + e.name : e.name;
          if (e.isDirectory()) out.push(...await walkLoras(path.join(dir, e.name), rel));
          else if (/\.(safetensors|pt|ckpt|bin)$/i.test(e.name)) out.push({ rel, name: e.name });
        }
        return out;
      };
      const files = await walkLoras(loraDir);
      const statByRel = new Map();
      // 控制台 25s 自动刷新：目录指纹没变就直接回缓存，别每次都重读 73 个文件的头。
      // 指纹 = 每个文件的 路径+大小+mtime，外加三张表的 mtime（改中文名/触发词要能立刻生效）。
      const dirSig = await (async () => {
        const parts = [loraDir];
        for (const f of files) {
          try {
            const st = await fs.promises.stat(path.join(loraDir, f.rel));
            statByRel.set(f.rel, st);
            parts.push(f.rel + ':' + st.size + ':' + st.mtimeMs);
          } catch { parts.push(f.rel); }
        }
        for (const extra of ['lora-rank.json', 'lora-cn.json', 'lora-triggers.json', 'lora-meta.json', 'lora-trigger-overrides.json']) {
          try { parts.push(extra + ':' + (await fs.promises.stat(path.join(STATE_DIR, extra))).mtimeMs); } catch {}
        }
        const str = parts.join('|');
        let acc = 0;
        for (let i = 0; i < str.length; i++) acc = (acc * 31 + str.charCodeAt(i)) | 0;
        return files.length + ':' + acc;
      })();
      const cachedList = listCache;
      if (cachedList && cachedList.payload.dir === loraDir && cachedList.sig === dirSig && Date.now() - cachedList.at < 600000) {
        return { ...cachedList.payload, cached: true, ageMs: Date.now() - cachedList.at };
      }
      let manualRank = {};
      try {
        manualRank = JSON.parse(await fs.promises.readFile(path.join(STATE_DIR, 'lora-rank.json'), 'utf8'));
      } catch { /* 没有人工排名就用启发式 */ }
      let cnMap = {};
      try {
        cnMap = JSON.parse(await fs.promises.readFile(path.join(STATE_DIR, 'lora-cn.json'), 'utf8'));
      } catch { /* 没标注就留空 */ }
      // 控制台「LoRA 角色表」用的触发词：调校表（tools/comfy_flow.py LORA_TUNING，
      // 由 tools/lora_watch.py 每次同步导出）> lora-meta.json 训练词 > 训练标签兜底。
      // 两张表的键一律转小写再查：调校表键是 casefold（zzz_xxx），文件名是 ZZZ_XXX，
      // 大小写对不上就会静默回落到训练标签（实测露西被当成 side ponytail）。
      let triggerMap = {};
      try {
        for (const [k, v] of Object.entries(JSON.parse(await fs.promises.readFile(path.join(STATE_DIR, 'lora-triggers.json'), 'utf8')))) {
          triggerMap[String(k).toLowerCase()] = v;
        }
      } catch { /* 还没导出过就回落训练词 */ }
      // 控制台手填的触发词（最高优先级，永不被 lora_sync 覆盖）
      let triggerOverride = {};
      try {
        for (const [k, v] of Object.entries(JSON.parse(await fs.promises.readFile(path.join(STATE_DIR, 'lora-trigger-overrides.json'), 'utf8')))) {
          triggerOverride[String(k).toLowerCase()] = v;
        }
      } catch { /* 没手填就跳过 */ }
      const metaTriggerMap = {};
      let metaAll = {};
      try {
        metaAll = JSON.parse(await fs.promises.readFile(path.join(STATE_DIR, 'lora-meta.json'), 'utf8'));
        for (const [k, v] of Object.entries(metaAll)) metaTriggerMap[String(k).toLowerCase()] = String(v?.triggers || '');
      } catch { /* 没表就只用调校表 */ }
      const pickTrigger = (file, baseName, tags) => {
        const kb = String(baseName).toLowerCase();
        const kf = String(file).toLowerCase();
        const manual = triggerOverride[kb] || triggerOverride[kf];
        if (manual) return String(manual);
        // 2026-12-04：调校表里的空字符串是「显式声明没有触发词」，不能用 || 判断（空串是 falsy），
        // 否则会掉回训练词第一个 token，把 1girl / 3d / jacket 当成触发词写进 prompt。
        const has = (m, k) => Object.prototype.hasOwnProperty.call(m, k);
        if (has(triggerMap, kb)) return String(triggerMap[kb]);
        if (has(triggerMap, kf)) return String(triggerMap[kf]);
        const raw = metaTriggerMap[kb] || metaTriggerMap[kf] || '';
        for (const piece of raw.split(',')) {
          const tok = piece.trim();
          if (!tok) continue;
          if (GENERIC_TAGS.has(tok.toLowerCase())) continue;
          if (tok.length > 40 || tok.includes(':')) continue;
          return tok;
        }
        return tags.find((t) => !GENERIC_TAGS.has(String(t).toLowerCase())) || '';
      };
      const out = [];
      for (const { rel: file, name: baseName } of files) {
        const full = path.join(loraDir, file);
        const st = statByRel.get(file) ?? await fs.promises.stat(full);
        let outputName = '';
        let base = '';
        let topTags = [];
        let dim = 0;
        try {
          const fd = await fs.promises.open(full, 'r');
          // 【2026-11-18 修·P2】原来 closeSync 写在读取之后的直线上：文件损坏 / readSync 抛错 /
          // 长度字段异常时会跳出，fd 永不关闭；扫两轮几百个 LoRA 就可能撞 EMFILE，
          // 把整个桥接的 fs 操作（含状态落盘）一起拖死。改成 try/finally 必关。
          let lenBuf, head;
          try {
            lenBuf = Buffer.alloc(8);
            await fd.read(lenBuf, 0, 8, 0);
            const len = Number(lenBuf.readBigUInt64LE(0));
            head = Buffer.alloc(Math.min(len, 2 * 1024 * 1024));
            await fd.read(head, 0, head.length, 8);
          } finally {
            try { await fd.close(); } catch {}
          }
          const meta = JSON.parse(head.toString('utf8').replace(/\u0000+$/, '')).__metadata__ || {};
          outputName = String(meta.ss_output_name || '');
          base = String(meta.ss_base_model_version || meta.ss_sd_model_name || '');
          dim = Number(meta.ss_network_dim || 0) || 0;
          const counts = {};
          for (const bucket of Object.values(JSON.parse(String(meta.ss_tag_frequency || '{}')))) {
            for (const [k, v] of Object.entries(bucket)) counts[k] = (counts[k] || 0) + Number(v || 0);
          }
          topTags = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k);
        } catch (error) {
          log(`[LoRA] 元数据读取失败 ${file}: ${error?.message || error}`);
        }
        // 千问系的 safetensors 头部很多没写 ss_base_model_version，直读得到空底座，
        // 控制台就没法按底座筛选；回落 lora-meta.json 里 Civitai 记的 baseModel。
        if (!base) {
          try {
            const fromMeta = metaAll[file] || metaAll[baseName];
            if (fromMeta && fromMeta.base) base = String(fromMeta.base);
          } catch { /* 没表就算了，底座留空 */ }
        }
        // 有些文件两处都拿不到底座（绝区零那批作者只写了 _IL 后缀，头部没写 baseModel），
        // 按文件名兜底识别，否则控制台会把它们丢进「其他底座」。
        if (!base || /^unknown$/i.test(base)) {
          const nm = String(file).toLowerCase();
          if (nm.includes('qwen')) base = 'qwen_image_2';
          else if (/_il|ilv\d|illustrious|noobai|pony/.test(nm)) base = 'Illustrious';
        }
        // 角色分组键：优先"像角色 tag 的标签"（带括号或含作品名），否则退回训练输出名/文件名。
        // 光按第一个非通用标签会把 pointy ears / blue hair / japanese clothes 这类外观词当角色名。
        const looksLikeChar = (t) => /[（(]|waves|genshin|honkai|star\s?rail|impact|zenless|arknights|fate|blue\s?archive|nikke/i.test(String(t)) && !GENERIC_TAGS.has(String(t).toLowerCase());
        // 【2026-11-11 修·P1】上面这条只认「带括号或带作品名」的标签，纯角色名单词全落空 ——
        // 实测真实库 48 个文件被分成 48 个组、0 个重复组，等于「同角色多版本挑最好的」整体空转
        // （cyrene / camellya / zani / phoebe / denia 这类一个都识别不出来）。
        // 兜底：去掉通用标签后排名第一、且占比超过 40% 的标签，直接当角色 tag，不再要求带作品名。
        const dominantTag = (() => {
          const total = topTags.length ? Object.values(topTags.reduce((acc, t) => ({ ...acc, [t]: 1 }), {})).length : 0;
          if (!topTags.length) return '';
          const first = String(topTags[0] || '').toLowerCase();
          if (!first || GENERIC_TAGS.has(first)) return '';
          if (/^\d+$/.test(first) || first.length < 3 || first.length > 40) return '';
          // 外观/风格词不算角色名
          if (/hair|eyes|ears|clothes|dress|skirt|uniform|background|style|pose|smile|blush|looking|standing|sitting/i.test(first)) return '';
          return topTags[0];
        })();
        const charTag = topTags.find(looksLikeChar) || dominantTag || '';
        // 输出名里的中文（很多国内作者会写成"KC-ill-鸣潮-绯雪"）比英文缩写更像角色名
        const cjk = (String(outputName).match(/[\u4e00-\u9fa5]{2,}/g) || []).join('');
        const group = String(charTag || cjk || outputName || baseName.replace(/\.\w+$/, ''))
          .toLowerCase()
          .replace(/\s*-\s*(ill|tanger|illustrious).*$/i, '')
          // 【2026-11-11 修·P2】顺序换一下：原来先跑 \b(ilv?…) 再换下划线，而
          // "_ilv1.0" 前面是下划线（单词字符），\b 不成立删不掉，转成空格后反而成了独立词 ——
          // 同角色的 _ilv1.0 / _ilv2.0 两个版本永远分不到一组。先把 _ - 换成空格再删底座标记。
          .replace(/[_-]+/g, ' ')
          .replace(/\b(ilv?[\d.]+|xl|lora|v\d+)\b/gi, ' ')
          // 有的训练器把标签写成 cantarella\(wuthering waves\)，转义反斜杠会让同角色分不到一组
          .replace(/\\/g, '')
          .replace(/\s*\(\s*/g, ' (')
          .replace(/\s*\)/g, ')')
          .replace(/\s+/g, ' ')
          .trim();
        // 启发式评分（0-6）：只为排序给个参考，不代表真实质量
        let score = 0;
        const reasons = [];
        if (/v1[_-]?0|sdxl_base_v1/i.test(base)) { score += 2; reasons.push('底座 sdxl v1.0'); }
        if (dim >= 32) { score += 1; reasons.push(`dim ${dim}`); }
        if (st.size > 150 * 1024 * 1024) { score += 1; reasons.push(`${Math.round(st.size / 1048576)}MB`); }
        if (charTag) { score += 2; reasons.push(`角色标签 ${charTag}`); }
        const manual = manualRank[baseName] || manualRank[file] || null;
        const cn = cnMap[baseName] || cnMap[file] || '';
        const trigger = pickTrigger(file, baseName, topTags);
        let baseKind = 'unknown';
        let usage = '';
        if (cn.startsWith('视频·') || /minimax|h3_/i.test(baseName)) {
          baseKind = 'h3';
          usage = '';
        } else {
          if (/qwen/i.test(base)) baseKind = 'qwen21';
          else if (/illustrious|noob|sdxl|pony/i.test(base)) baseKind = 'illustrious';
          if (baseKind !== 'unknown') {
            usage = `comfy_draw(${JSON.stringify({
              base: baseKind,
              loras: [{ name: file }],
              prompt: trigger ? `${trigger}, 描述画面和场景` : '描述画面和场景'
            })})`;
          }
        }
        out.push({
          file,
          cn,
          trigger,
          outputName,
          base,
          baseKind,
          dim,
          topTags,
          group,
          heuristic: score,
          heuristicWhy: reasons.join('、'),
          rank: manual?.score ?? null,
          preferred: manual?.preferred === true,
          mb: Math.round(st.size / 1048576),
          usage
        });
      }
      // 同角色多条：按 人工排名 > 启发式评分 > 文件大小 排序，并给出 groups 摘要
      const groups = {};
      for (const item of out) (groups[item.group] ||= []).push(item);
      const duplicates = Object.entries(groups).filter(([, list]) => list.length > 1).map(([group, list]) => {
        const sorted = [...list].sort((a, b) => (Number(b.rank ?? -1) - Number(a.rank ?? -1)) || (b.heuristic - a.heuristic) || (b.mb - a.mb));
        sorted.forEach((item, i) => { item.sameGroupRank = i + 1; });
        return { group, pick: sorted[0].file, candidates: sorted.map((x) => `${x.file}（heuristic ${x.heuristic}${x.rank !== null ? `，人工 ${x.rank}` : ''}）`) };
      });
      const payload = {
        ok: true, dir: loraDir, count: out.length, duplicates, loras: out,
        updatedAt: Date.now(), sig: dirSig,
      };
      if (version === generation) listCache = { sig: dirSig, at: Date.now(), payload };
      return payload;
    }
  }
  // ── LoRA 触发词手填（控制台卡片上的「补」按钮）────────────────────
  // 只写 state/lora-trigger-overrides.json，不碰模型文件；优先级高于调校表和训练词。

  on('POST', '/api/loras/trigger', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const rel = String(body.file ?? '').trim();
    const trigger = String(body.trigger ?? '').trim().slice(0, 120);
    const root = resolveLoraDir();
    const absRoot = path.resolve(root);
    const target = path.resolve(root, rel);
    if (!rel || !target.startsWith(absRoot + path.sep) || !fs.existsSync(target)) {
      sendJson({ ok: false, error: '文件不在 LoRA 目录内' }, 400);
      return;
    }
    const store = path.join(STATE_DIR, 'lora-trigger-overrides.json');
    let map = {};
    try { map = JSON.parse(fs.readFileSync(store, 'utf8')); } catch { /* 首次为空 */ }
    const key = path.basename(rel).toLowerCase();
    if (trigger) map[key] = trigger;
    else delete map[key];
    fs.writeFileSync(store, JSON.stringify(map, null, 1), 'utf8');
    generation++;
    scans.clear();
    listCache = null;
    sendJson({ ok: true, file: key, trigger });
  });
}

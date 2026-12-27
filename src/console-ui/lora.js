import { api } from './api.js';
import { esc, showConsoleToast } from './display.js';

const CATS = {
  char:   { label: '角色',     color: '#5b8def' },
  style:  { label: '风格画质', color: '#c77dff' },
  pose:   { label: '姿势表情', color: '#f0a05a' },
  cloth:  { label: '服装',     color: '#2ec4b6' },
  anatom: { label: '解剖',     color: '#e26d6d' },
  video:  { label: '视频',     color: '#f2c94c' },
  other:  { label: '其他',     color: '#8b8b8b' },
};
const CAT_LABEL = { all: '全部', char: '角色', style: '风格画质', pose: '姿势表情', cloth: '服装', anatom: '解剖', video: '视频', other: '其他' };

let state = { data: null, q: '', cat: 'char', base: 'all', target: 'guanghui', series: '', card: 'all', editing: null, view: 'cards', lastSig: '', timer: null, flash: '' };

const catOf = (cn) => {
  const head = String(cn || '').split('·')[0];
  if (head === '角色') return 'char';
  if (head === '风格' || head === '画风' || head === '画质') return 'style';
  if (head === '姿势' || head === '表情') return 'pose';
  if (head === '服装') return 'cloth';
  if (head === '解剖') return 'anatom';
  if (head === '视频') return 'video';
  return 'other';
};
const seriesOf = (item) => {
  const m = /（([^（）]+)）\s*$/.exec(String(item.cn || ''));
  if (m) return m[1];
  const parts = String(item.file || '').split('\\');
  if (parts.length > 2) return parts[1].startsWith('千问-') ? '千问专用' : parts[1];
  return '未分类';
};
const baseKind = (base) => {
  const b = String(base || '').toLowerCase();
  if (b.includes('qwen')) return 'qwen';
  if (b.includes('illustrious') || b.includes('noob')) return 'illustrious';
  if (b.includes('sdxl') || b.includes('v1')) return 'sdxl';
  return b ? '其他' : '未知';
};
const fmtTime = (ts) => {
  const d = new Date(ts || Date.now());
  return d.toLocaleTimeString('zh-CN', { hour12: false });
};

function loraCopy(text, notice = '') {
  if (!text) return;
  const done = () => showConsoleToast(notice || '已复制：' + String(text).slice(0, 60));
  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done).catch(fb); return; }
  fb();
  function fb() {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try {
      if (document.execCommand('copy')) done();
      else showConsoleToast('复制失败');
    } catch (e) { showConsoleToast('复制失败'); }
    finally { ta.remove(); }
  }
}

const items = () => (state.data && state.data.loras) || [];
const cardTags = (it, key) => (Array.isArray(it && it[key]) ? it[key] : []);
const hasCard = (it) => cardTags(it, 'identityTags').length > 0 || cardTags(it, 'outfitTags').length > 0;
const issuesOf = (it) => (Array.isArray(it && it.cardIssues) ? it.cardIssues : []);

function filtered() {
  const q = state.q.trim().toLowerCase();
  return items().filter((it) => {
    if (state.cat !== 'all' && catOf(it.cn) !== state.cat) return false;
    if (state.base !== 'all' && groupOf(it) !== state.base) return false;
    if (state.series && seriesOf(it) !== state.series) return false;
    if (state.card === 'has' && !hasCard(it)) return false;
    if (state.card === 'missing' && !(catOf(it.cn) === 'char' && !hasCard(it))) return false;
    if (state.card === 'issue' && !issuesOf(it).length) return false;
    if (!q) return true;
    const variants = Array.isArray(it.variants) ? it.variants : [];
    return [it.cn, it.group, it.file, it.trigger, it.outputName, seriesOf(it), it.notes || '',
      ...cardTags(it, 'identityTags'), ...cardTags(it, 'outfitTags'),
      ...cardTags(it, 'cardAliases'), ...cardTags(it, 'cardTriggers'), ...cardTags(it, 'avoid'),
      ...variants.flatMap((v) => [v.name || '', v.trigger || '', ...(v.aliases || []), v.notes || ''])].join(' ').toLowerCase().includes(q);
  }).sort((a, b) => String(a.cn || a.file).localeCompare(String(b.cn || b.file), 'zh') || (b.mb - a.mb));
}

const BASE_LABEL = { all: '全部底座', guanghui: '光辉 SDXL', qwen: '千问 qwen21', h3: 'H3 视频', other: '其他底座' };
const baseGroup = (base) => {
  const b = String(base || '').toLowerCase();
  if (b.includes('qwen')) return 'qwen';
  if (b.includes('illustrious') || b.includes('noob') || b.includes('sdxl') || b.includes('pony')) return 'guanghui';
  return 'other';
};
// 视频类 LoRA（MiniMax H3 的 turbo）文件头写的是 qwen_image_2（H3 基于 Qwen-Image 架构），
// 但它只能配 H3 视频模型，不能配 qwen21 图像底模 —— 所以按「H3 视频」单独成组，别混进千问。
const isVideoLora = (it) => {
  const cn = String((it && it.cn) || '');
  const f = String((it && it.file) || '').toLowerCase();
  return cn.startsWith('视频·') || /minimax|h3_/.test(f);
};
const baseKindGroup = { illustrious: 'guanghui', qwen21: 'qwen', h3: 'h3', unknown: 'other' };
const groupOf = (it) => baseKindGroup[it?.baseKind] ?? (isVideoLora(it) ? 'h3' : baseGroup(it?.base));
const baseColor = (base, it) => {
  const g = it ? groupOf(it) : baseGroup(base);
  if (g === 'qwen') return '#7c5cff';
  if (g === 'guanghui') return '#3f8cff';
  if (g === 'h3') return '#12b5a5';
  return '#8b8b8b';
};
const TARGET_LABEL = { guanghui: '光辉 SDXL', qwen: '千问 qwen21', h3: 'H3 视频' };
const targetName = () => TARGET_LABEL[state.target] || state.target;
const baseShort = (base, it) => {
  const g = it ? groupOf(it) : baseGroup(base);
  if (g === 'qwen') return '千问';
  if (g === 'guanghui') return '光辉';
  if (g === 'h3') return 'H3 视频';
  return baseKind(base);
};

function renderBaseCounts() {
  const box = document.getElementById('loraBaseSeg');
  if (!box) return;
  const counts = { all: items().length, guanghui: 0, qwen: 0, h3: 0, other: 0 };
  for (const it of items()) { const g = groupOf(it); counts[g] = (counts[g] || 0) + 1; }
  box.querySelectorAll('button').forEach((b) => {
    const key = b.dataset.base;
    b.innerHTML = esc(BASE_LABEL[key] || key) + ' <i>' + (counts[key] || 0) + '</i>';
    b.classList.toggle('active', key === state.base);
  });
}
function renderStats() {
  const box = document.getElementById('loraRolesStats');
  if (!box) return;
  const all = items();
  const chars = all.filter((x) => catOf(x.cn) === 'char');
  const series = new Set(chars.map(seriesOf).filter((x) => x && x !== '未分类'));
  const noTrig = all.filter((x) => !x.trigger);
  const gb = all.reduce((n, x) => n + (x.mb || 0), 0) / 1024;
  const missChar = all.filter((x) => catOf(x.cn) === 'char' && !x.trigger).length;
  const needless = all.filter((x) => catOf(x.cn) !== 'char' && !x.trigger).length;
  const missingCard = all.filter((x) => catOf(x.cn) === 'char' && !hasCard(x)).length;
  const cardIssueCount = all.filter((x) => issuesOf(x).length).length;
  const cells = [
    ['总计', all.length, '条 LoRA'],
    ['光辉', all.filter((x) => groupOf(x) === 'guanghui').length, '条 SDXL 可用'],
    ['千问', all.filter((x) => groupOf(x) === 'qwen').length, '条 qwen21 专用'],
    ['H3 视频', all.filter((x) => groupOf(x) === 'h3').length, '条视频专用'],
    ['角色', chars.length, '条角色'],
    ['已建卡', all.filter((x) => hasCard(x)).length, '条有身份词'],
    ['缺角色卡', missingCard, '条待补'],
    ['卡片告警', cardIssueCount, '条待核对'],
    ['作品', series.size, '个系列'],
    ['缺触发词', missChar, '条角色待补'],
    ['无需触发词', needless, '条画质/视频类'],
    ['占用', gb.toFixed(2) + 'G', '磁盘'],
  ];
  box.innerHTML = cells.map(([k, v, sub]) => '<div class="lr-stat"><b>' + esc(v) + '</b><span>' + esc(k) + ' · ' + esc(sub) + '</span></div>').join('');
}

function renderChips() {
  const box = document.getElementById('loraRolesChips');
  if (!box) return;
  const pool = state.cat === 'all' ? items() : items().filter((x) => catOf(x.cn) === state.cat);
  const counts = {};
  for (const it of pool) { const s = seriesOf(it); counts[s] = (counts[s] || 0) + 1; }
  const list = Object.entries(counts).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'zh'));
  let html = '<button class="lr-chip' + (state.series ? '' : ' active') + '" data-series="">全部作品</button>';
  html += list.map(([name, n]) => '<button class="lr-chip' + (state.series === name ? ' active' : '') + '" data-series="' + esc(name) + '">' + esc(name) + ' <span style="opacity:.6">' + n + '</span></button>').join('');
  box.innerHTML = html;
}

function renderSegCounts() {
  const counts = { all: items().length };
  for (const it of items()) { const c = catOf(it.cn); counts[c] = (counts[c] || 0) + 1; }
  document.querySelectorAll('#loraRolesSeg button').forEach((b) => {
    const key = b.dataset.cat;
    const n = counts[key] || 0;
    // 标签必须取自固定表：早先回落 b.textContent 会把上一轮已渲染的数字再拼一遍（「全部 73 73 73…」）。
    b.innerHTML = esc(CAT_LABEL[key] || key) + ' <i>' + n + '</i>';
    b.classList.toggle('active', key === state.cat);
  });
}

function renderCards(list) {
  const box = document.getElementById('loraRolesCards');
  if (!box) return;
  if (!list.length) { box.innerHTML = '<div class="lr-empty">没有匹配的 LoRA</div>'; return; }
  box.innerHTML = list.map((it) => {
    const cat = catOf(it.cn);
    const color = (CATS[cat] || CATS.other).color;
    const trig = it.trigger || '';
    const score = (it.rank !== null && it.rank !== undefined) ? it.rank : it.heuristic;
    const pct = Math.max(0, Math.min(100, Number(score || 0) / 6 * 100));
    const series = seriesOf(it);
    const mismatch = groupOf(it) !== state.target;
    const tags = cardTags(it, 'identityTags');
    const issues = issuesOf(it);
    const cardRow = cat === 'char' || tags.length
      ? '<div class="lr-row lr-cardrow">'
        + (tags.length ? '<span class="lr-badge lr-card-ok">角色卡 ' + tags.length + '</span>' : '<span class="lr-badge lr-card-missing">缺角色卡</span>')
        + (issues.length ? '<span class="lr-badge lr-card-warn" title="' + esc(issues.join('；')) + '">⚠ ' + esc(issues[0]) + '</span>' : '')
        + '</div>'
        + (tags.length ? '<div class="lr-tags" title="' + esc(tags.join(', ')) + '">' + tags.slice(0, 6).map((t) => '<span class="lr-tag">' + esc(t) + '</span>').join('') + (tags.length > 6 ? '<span class="lr-tag more">+' + (tags.length - 6) + '</span>' : '') + '</div>' : '')
      : '';
    const actions = '<div class="lr-actions">'
      + (tags.length ? '<button class="small" type="button" data-copy="' + encodeURIComponent(tags.join(', ')) + '" title="复制角色卡外观词">复制外观</button>' : '')
      + (cat === 'char' || tags.length ? '<button class="small" type="button" data-card-edit="' + encodeURIComponent(it.file) + '">' + (tags.length ? '编辑' : '建卡') + '</button>' : '')
      + copyUsageButton(it) + '</div>';
    return '<div class="lr-card' + (mismatch ? ' lr-bad' : '') + '" style="--lr-accent:' + color + '">'
      + '<h4 title="' + esc(it.cn || it.file) + '">' + esc(it.cn || it.group || it.file) + '</h4>'
      + (mismatch
          ? '<div class="lr-row"><span class="lr-badchip" title="当前底模 ' + esc(targetName()) + '，挂上去出图侧会直接拦">底模不匹配 · 需要 ' + esc(baseShort(it.base, it)) + '</span></div>'
          : '')
      + (trig
          ? '<span class="lr-trig" data-copy="' + encodeURIComponent(trig) + '" title="点一下复制触发词">' + esc(trig) + '</span>'
          : '<div class="lr-row" style="gap:6px"><span class="lr-trig none" title="' + (cat === 'char' ? '角色卡缺触发词，点右边补' : '风格/画质/视频类 LoRA 靠提示词描述激活，一般不需要触发词') + '">'
            + (cat === 'char' ? '缺触发词' : '无需触发词') + '</span>'
            + '<button class="small" data-fill="' + encodeURIComponent(it.file) + '" title="手动指定触发词，填完出图侧同步生效">补</button></div>')
      + '<div class="lr-row"><span class="lr-badge" style="color:' + color + '">' + esc(series) + '</span>'
        + '<span class="lr-badge" style="color:' + baseColor(it.base, it) + '" title="底座 ' + esc(it.base || '未知') + '">' + esc(baseShort(it.base, it)) + (it.dim ? ' · dim ' + it.dim : '') + '</span>'
        + '<span class="lr-badge">' + it.mb + 'MB</span></div>'
      + cardRow
      + '<div class="lr-bar" title="启发式评分 ' + esc(String(score ?? 0)) + '"><i style="width:' + pct + '%"></i></div>'
      + '<div class="lr-footrow"><span title="' + esc(it.file) + '">' + esc(String(it.file).split('\\').pop()) + '</span>'
        + actions + '</div>'
      + '</div>';
  }).join('');
}

function copyUsageButton(it) {
  return '<button class="small" type="button" data-lora-file="' + encodeURIComponent(it.file) + '">复制调用</button>';
}

function renderTable(list) {
  const body = document.getElementById('loraRolesBody');
  if (!body) return;
  if (!list.length) { body.innerHTML = '<tr><td colspan="8" class="meta">没有匹配的 LoRA</td></tr>'; return; }
  body.innerHTML = list.map((it) => {
    const cat = catOf(it.cn);
    const color = (CATS[cat] || CATS.other).color;
    const trig = it.trigger || '';
    const score = (it.rank !== null && it.rank !== undefined) ? (it.rank + '（人工）') : String(it.heuristic ?? '');
    const tags = cardTags(it, 'identityTags');
    const issues = issuesOf(it);
    const cardCell = cat === 'char' || tags.length
      ? (tags.length ? '<span class="lr-tag">' + tags.length + ' 词</span>' : '<span class="lr-badge lr-card-missing">缺卡</span>')
        + (issues.length ? ' <span class="lr-badge lr-card-warn" title="' + esc(issues.join('；')) + '">⚠</span>' : '')
        + ' <button class="small" type="button" data-card-edit="' + encodeURIComponent(it.file) + '">' + (tags.length ? '编辑' : '建卡') + '</button>'
      : '<span class="meta">—</span>';
    return '<tr>'
      + '<td><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:' + color + ';margin-right:6px"></span><strong>' + esc(it.cn || it.group || it.file) + '</strong></td>'
      + '<td>' + (trig ? '<code style="cursor:pointer" data-copy="' + encodeURIComponent(trig) + '">' + esc(trig) + '</code>' : '<span class="meta">—</span>') + '</td>'
      + '<td>' + cardCell + '</td>'
      + '<td class="meta">' + esc(it.file) + '</td>'
      + '<td class="meta"' + (groupOf(it) !== state.target ? ' style="color:#e03131"' : '') + '>' + esc(baseShort(it.base, it)) + (it.dim ? ' · dim ' + it.dim : '') + (groupOf(it) !== state.target ? ' ⚠' : '') + '</td>'
      + '<td class="meta">' + it.mb + 'MB</td>'
      + '<td class="meta">' + esc(score) + '</td>'
      + '<td>' + copyUsageButton(it) + '</td>'
      + '</tr>';
  }).join('');
}

function render() {
  const list = filtered();
  renderStats();
  renderSegCounts();
  renderBaseCounts();
  renderChips();
  if (state.view === 'cards') { renderCards(list); } else { renderTable(list); }
  const msg = document.getElementById('loraRolesMsg');
  if (msg) msg.textContent = '显示 ' + list.length + ' / ' + items().length + ' 条' + (state.flash ? ' · ' + state.flash : '');
  state.flash = '';
}

async function loadLoraRoles(force) {
  const live = document.getElementById('loraRolesLive');
  try {
    const data = await api('/api/loras/list');
    if (!data || data.ok !== true) throw new Error((data && data.error) || '接口返回失败');
    const sig = String(data.sig || (data.count + ':' + (data.updatedAt || '')));
    const prevCount = items().length;
    const changed = state.lastSig && state.lastSig !== sig;
    state.data = data;
    state.lastSig = sig;
    if (changed) {
      const delta = items().length - prevCount;
      state.flash = delta > 0 ? ('有 ' + delta + ' 条新 LoRA') : '列表已更新';
      if (prevCount && delta > 0 && document.getElementById('loraRolesLive')) {
        showConsoleToast('LoRA 表已自动更新：+' + delta + ' 条');
      }
    }
    if (state.cat !== 'all' && !items().some((x) => catOf(x.cn) === state.cat)) state.cat = 'char';
    render();
    const upd = document.getElementById('loraRolesUpdated');
    if (upd) upd.textContent = '最后更新 ' + fmtTime(data.updatedAt) + (data.cached ? '（缓存）' : '');
    if (live) { live.textContent = '● 自动刷新 25s'; live.classList.remove('stale'); }
  } catch (e) {
    if (live) { live.textContent = '● 连接中断'; live.classList.add('stale'); }
    const msg = document.getElementById('loraRolesMsg');
    if (msg) msg.textContent = '读取失败：' + (e && e.message ? e.message : e);
  }
}

function openCardEditor(file) {
  const it = items().find((x) => x.file === file);
  const modal = document.getElementById('loraCardModal');
  if (!it || !modal) return;
  state.editing = it;
  const tags = cardTags(it, 'identityTags');
  const issues = issuesOf(it);
  document.getElementById('loraCardTitle').textContent = (it.cn || it.group || it.file) + ' · 角色卡';
  document.getElementById('loraCardFile').textContent = it.file;
  document.getElementById('loraCardIssues').innerHTML = issues.length
    ? issues.map((x) => '<span class="lr-badge lr-card-warn">⚠ ' + esc(x) + '</span>').join(' ')
    : '<span class="lr-badge lr-card-ok">' + (hasCard(it) ? '结构校验通过' : '尚未建卡，保存后生成覆盖层') + '</span>';
  document.getElementById('loraCardTrigger').value = it.trigger || '';
  document.getElementById('loraCardIdentity').value = tags.join(', ');
  document.getElementById('loraCardOutfit').value = cardTags(it, 'outfitTags').join(', ');
  document.getElementById('loraCardWeight').value = it.recommendedWeight ?? '';
  document.getElementById('loraCardAliases').value = cardTags(it, 'cardAliases').join(', ');
  document.getElementById('loraCardOutfitTrigger').value = it.outfitTrigger || '';
  document.getElementById('loraCardAvoid').value = cardTags(it, 'avoid').join(', ');
  document.getElementById('loraCardVariants').value = JSON.stringify(Array.isArray(it.variants) ? it.variants : [], null, 1);
  document.getElementById('loraCardNotes').value = it.notes || '';
  state.cardDefaults = {
    weight: String(it.recommendedWeight ?? ''),
    aliases: cardTags(it, 'cardAliases').join(', '),
    outfitTrigger: it.outfitTrigger || '',
    avoid: cardTags(it, 'avoid').join(', '),
    variants: JSON.stringify(Array.isArray(it.variants) ? it.variants : []),
  };
  modal.hidden = false;
  document.getElementById('loraCardIdentity').focus();
}

function closeCardEditor() {
  const modal = document.getElementById('loraCardModal');
  if (modal) modal.hidden = true;
  state.editing = null;
}

function saveCardEditor(reset) {
  const it = state.editing;
  if (!it) return;
  const payload = reset ? { file: it.file, reset: true } : {
    file: it.file,
    identity: document.getElementById('loraCardIdentity').value,
    outfit: document.getElementById('loraCardOutfit').value,
    notes: document.getElementById('loraCardNotes').value,
  };
  if (!reset) {
    const trigger = document.getElementById('loraCardTrigger').value.trim();
    if (trigger !== (it.trigger || '')) payload.trigger = trigger;
    const defaults = state.cardDefaults || {};
    const weight = document.getElementById('loraCardWeight').value.trim();
    if (weight !== (defaults.weight ?? '')) payload.recommended_weight = weight === '' ? null : Number(weight);
    const aliases = document.getElementById('loraCardAliases').value.trim();
    if (aliases !== (defaults.aliases ?? '')) payload.aliases = aliases;
    const outfitTrigger = document.getElementById('loraCardOutfitTrigger').value.trim();
    if (outfitTrigger !== (defaults.outfitTrigger ?? '')) payload.outfit_trigger = outfitTrigger;
    const avoid = document.getElementById('loraCardAvoid').value.trim();
    if (avoid !== (defaults.avoid ?? '')) payload.avoid = avoid;
    const variantsRaw = document.getElementById('loraCardVariants').value.trim() || '[]';
    if (variantsRaw !== (defaults.variants ?? '[]')) {
      try { payload.variants = JSON.parse(variantsRaw); }
      catch { showConsoleToast('形态 variants 不是合法 JSON'); return; }
    }
  }
  api('/api/loras/card', 'POST', payload).then((d) => {
    if (!d || d.ok !== true) throw new Error((d && d.error) || '接口返回失败');
    showConsoleToast(reset ? '已恢复内置角色卡' : '角色卡已保存');
    closeCardEditor();
    void loadLoraRoles(true);
  }).catch((e) => showConsoleToast('保存失败：' + e.message));
}

function startPolling() {
  if (state.timer) return;
  state.timer = setInterval(() => {
    if (document.hidden) return;
    const sec = document.getElementById('section-lora-roles');
    if (sec && sec.hidden) return;
    void loadLoraRoles(true);
  }, 25000);
}

document.addEventListener('DOMContentLoaded', () => {
  const search = document.getElementById('loraRolesSearch');
  const seg = document.getElementById('loraRolesSeg');
  const chips = document.getElementById('loraRolesChips');
  const cards = document.getElementById('loraRolesCards');
  const viewBtn = document.getElementById('loraRolesView');
  const refresh = document.getElementById('loraRolesRefresh');
  if (!search) return;
  search.addEventListener('input', () => { state.q = search.value; render(); });
  const cardFilter = document.getElementById('loraCardFilter');
  cardFilter && cardFilter.addEventListener('change', () => { state.card = cardFilter.value; render(); });
  seg && seg.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-cat]');
    if (!b) return;
    state.cat = b.dataset.cat; state.series = ''; state.card = 'all';
    if (cardFilter) cardFilter.value = 'all';
    render();
  });
  document.getElementById('loraBaseSeg')?.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-base]');
    if (!b) return;
    state.base = b.dataset.base; state.series = '';
    // 切底座后当前分类可能一条都不剩（千问那 5 条全是非角色），别让人对着空白发呆：自动跳到「全部」。
    const pool = items().filter((it) => state.base === 'all' || groupOf(it) === state.base);
    if (state.cat !== 'all' && !pool.some((it) => catOf(it.cn) === state.cat)) state.cat = 'all';
    render();
  });
  chips && chips.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-series]');
    if (!b) return;
    const next = b.dataset.series || '';
    state.series = state.series === next ? '' : next;
    render();
  });
  const targetSel = document.getElementById('loraTargetBase');
  targetSel && targetSel.addEventListener('change', () => { state.target = targetSel.value; render(); });
  viewBtn && viewBtn.addEventListener('click', () => {
    state.view = state.view === 'cards' ? 'table' : 'cards';
    viewBtn.textContent = state.view === 'cards' ? '表格视图' : '卡片视图';
    const wrap = document.getElementById('loraRolesTableWrap');
    if (wrap) wrap.hidden = state.view === 'cards';
    if (cards) cards.hidden = state.view !== 'cards';
    render();
  });
  refresh && refresh.addEventListener('click', () => void loadLoraRoles(true));
  const onClick = (ev) => {
    const edit = ev.target.closest('[data-card-edit]');
    if (edit) { openCardEditor(decodeURIComponent(edit.dataset.cardEdit)); return; }
    const t = ev.target.closest('[data-copy]');
    if (t) { loraCopy(decodeURIComponent(t.dataset.copy)); return; }
    const fill = ev.target.closest('[data-fill]');
    if (fill) {
      const file = decodeURIComponent(fill.dataset.fill);
      const t = window.prompt('给这条 LoRA 设定触发词（会同步到出图侧；留空=清除）', '');
      if (t === null) return;
      api('/api/loras/trigger', 'POST', { file, trigger: t.trim() }).then((d) => {
        if (d && d.ok) { showConsoleToast(t.trim() ? '已保存触发词：' + t.trim() : '已清除触发词'); void loadLoraRoles(true); }
        else showConsoleToast('保存失败：' + ((d && d.error) || '未知错误'));
      }).catch((e) => showConsoleToast('保存失败：' + e.message));
      return;
    }
    const c = ev.target.closest('[data-lora-file]');
    if (c) {
      const file = decodeURIComponent(c.dataset.loraFile);
      const hit = items().find((x) => x.file === file);
      if (!hit?.usage) {
        showConsoleToast('底模未识别，暂无调用示例');
        return;
      }
      const notice = groupOf(hit) === state.target ? '' : '当前底模不匹配，已复制「' + baseShort(hit.base, hit) + '」调用';
      loraCopy(hit.usage, notice);
    }
  };
  document.getElementById('loraRolesCards')?.addEventListener('click', onClick);
  document.getElementById('loraRolesBody')?.addEventListener('click', onClick);
  const modal = document.getElementById('loraCardModal');
  document.getElementById('loraCardClose')?.addEventListener('click', closeCardEditor);
  document.getElementById('loraCardSave')?.addEventListener('click', () => saveCardEditor(false));
  document.getElementById('loraCardReset')?.addEventListener('click', () => {
    if (window.confirm('恢复为内置角色卡？运行期覆盖会删除。')) saveCardEditor(true);
  });
  document.getElementById('loraCardCopy')?.addEventListener('click', () => {
    const tags = cardTags(state.editing, 'identityTags');
    if (!tags.length) { showConsoleToast('还没有外观词'); return; }
    loraCopy(tags.join(', '), '已复制角色卡外观词');
  });
  modal && modal.addEventListener('click', (ev) => { if (ev.target === modal) closeCardEditor(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && modal && !modal.hidden) closeCardEditor(); });
  startPolling();
});

export { loadLoraRoles };

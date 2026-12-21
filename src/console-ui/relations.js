import {decisionTrace,layers,deliveryComparison,healthCard} from './emotion-details.js';
import { api } from './api.js';
import { esc } from './display.js';
import { radar, trendChart, behaviorCard, dateText } from './emotion-charts.js';

const center = document.getElementById('emotionCenter');
const el = name => document.getElementById('ec' + name);
const endpoint = '/api/socialV2/emotion-v3';
const moods = {joy:'开心', anger:'生气', hurt:'委屈', shy:'害羞', lust:'亲昵', tired:'疲惫', bored:'无聊', smug:'得意'};
const dimensions = {affinity:'好感',trust:'信任',familiarity:'熟悉',intimacy:'亲密',comfort:'舒适',respect:'尊重',disappointment:'失望',grudge:'记仇'};
const settings = {
  gain:['情绪灵敏度',0.2,3],maxMessageDelta:['单条变化上限',0.1,2],
  fatigueWindowMin:['重复衰减窗口（分钟）',0,720],fatigueStrength:['重复衰减强度',0,0.9],
  guestPositiveScale:['群友正向增长倍率',0.05,1],
  dailyGainCap:['每日好感上限',1,100],relationDecayDays:['好感半衰期（天）',1,365],
  relGainScale:['好感增长倍率',0.05,3],relLossScale:['好感降低倍率',0.5,6]
};
const modes = {v3:'V3 计分',shadow:'旧版计分 · V3 对照',legacy:'旧版计分'};
const traitLabels = {sensitivity:'敏感',pride:'自尊',grudge:'记仇',energy:'精力',shyness:'害羞',empathy:'共情',tolerance:'包容',stability:'稳定'};
let timeline = [];
const memories = {interview:'面试',rehab:'康复',competition:'比赛',creation:'共同创作',singing:'歌曲反馈',manual:'手动记录',help:'帮助',promise:'约定',disappoint:'期待落空',exam:'考试',return:'久别回归',gratitude:'感谢',shared:'共同经历',feedback:'作品反馈',conflict:'冲突',reconcile:'和解'};
let state, member, generation = 0, trial = 0, saving = false, pane = 'mood';
const status = (message, error = false) => {
  el('Status').textContent = message;
  el('Status').classList.toggle('err',error);
};
const signed = n => (n > 0 ? '+' : '') + Number(n || 0).toFixed(2);
const percent = n => Number.isFinite(n) ? Math.round(n * 100) + '%' : '—';
const empty = message => `<p class="meta">${esc(message)}</p>`;
const stamp = n => n ? dateText(n) : '暂无';
function field(name,label,value,min,max) {
  return `<label>${esc(label)}<input type="number" required step="any" min="${min}" max="${max}" data-field="${name}" value="${Number(value)}"></label>`;
}
function changes(form) {
  const patch = {};
  for (const input of form.querySelectorAll('[data-field]')) {
    if (input.valueAsNumber === Number(input.defaultValue)) continue;
    const [name,key] = input.dataset.field.split('.');
    if (key) (patch[name] ??= {})[key] = input.valueAsNumber;
    else patch[name] = input.valueAsNumber;
  }
  return patch;
}
function dirty(form) {
  if (!state) return false;
  return Object.keys(changes(form)).length > 0 || (form === el('SettingsForm') &&
    (el('Unified').checked !== state.settings.v32 || el('Enhanced').checked !== state.settings.v31 || el('Enabled').checked !== state.settings.enabled || el('Engine').value !== state.settings.mode));
}
const edited = () => ['MoodForm','MemberForm','SettingsForm'].some(name => dirty(el(name)));
function showPane(next) {
  pane = next;
  center.querySelectorAll('[data-pane]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.pane === pane)));
  center.querySelectorAll('[data-panel]').forEach(p => p.hidden = p.dataset.panel !== pane || (!state?.key && pane !== 'settings'));
  el('Picker').hidden = !state?.key || !['relations','memory','simulate'].includes(pane);
  el('Empty').hidden = !!state?.key || pane === 'settings';
}
function renderSettings(config) {
  el('Unified').checked = config.v32;
  el('Enhanced').checked = config.v31;
  el('Preset').value = '';
  el('Diff').textContent = '';
  el('Personality').innerHTML = Object.entries(traitLabels).map(([k,label])=>field('traits.'+k,label,config.traits[k],0,100)).join('');
  el('Enabled').checked = config.enabled;
  el('Engine').value = config.mode;
  el('Settings').innerHTML = Object.entries(settings).map(([key,[label,min,max]]) =>
    field(key,label,config[key],min,max)).join('');
  el('Baseline').innerHTML = Object.entries(moods).map(([key,label]) =>
    field('baseline.'+key,label+'基准',config.baseline[key],0,1)).join('');
  el('HalfLife').innerHTML = Object.entries(moods).map(([key,label]) =>
    field('halfLife.'+key,label+'（分钟）',config.halfLife[key],1,43200)).join('');
}
function renderMood() {
  const {label,valence,mood,history,events,members,lastMessageAt} = state;
  const recent = events.find(e => e.kind === 'incoming' && e.events?.length);
  el('Mood').innerHTML = `<div class="ec-lead"><strong>${esc(label)}</strong><span>心情值 ${signed(valence)}</span></div>` +
    Object.entries(moods).map(([k,title]) => `<div class="ec-meter"><span>${title}</span><progress aria-label="${title}" max="1" value="${Number(mood[k])}"></progress>${percent(mood[k])}</div>`).join('');
  el('Trend').innerHTML = trendChart(history,el('Range').value,'valence',state.at);
  el('Health').innerHTML=state.health?healthCard(state.health)+(state.health.oldestAt?empty('本群最早回放 · '+stamp(state.health.oldestAt)):''):'';
  el('Alerts').textContent = (state.alerts || []).join('\n');
  el('Traits').innerHTML = Object.entries(traitLabels).map(([k,t])=>meter(t,(state.traits?.[k]??50)/100)).join('')
    + (state.global ? '<p>全局疲惫 '+percent(state.global.tired)+' · 无聊 '+percent(state.global.bored)+'</p>' : '');
  renderRanking();
  const versions=el('Versions'), selected=versions.value;
  versions.replaceChildren(...(state.backups||[]).map(b=>new Option(stamp(b.at),b.id)));
  if (state.backups?.some(b=>b.id===selected)) versions.value=selected;
  center.querySelector('[data-archive="restore"]').disabled=!versions.value;
  el('Recent').innerHTML = `<p class="meta">${members.length} 位成员 · 最近消息 ${esc(stamp(lastMessageAt))}</p>` +
    (recent ? `<button data-pane-link="events">最近变化 · ${esc(recent.events.map(e => e.label).join('、'))} ${signed(recent.delta)} →</button>` : '');
  el('MoodFields').innerHTML = Object.entries(moods).map(([k,title]) => field(k,title,Number(mood[k]).toFixed(3),0,1)).join('');
}
function memoryRow(m,person,index) {
  const tag = memories[m.type] || '记忆';
  const title = person ? `<button data-person="${esc(person.userId)}">${esc(person.name)}</button>` : esc(tag);
  const resolved = m.type === 'conflict' ? (m.resolved ? ' · 已解决' : ' · 未解决') : '';
  return `<div class="ec-entry">${title}<span class="meta">${resolved} · ${esc(stamp(m.at))}</span><p>${esc(m.summary)}</p>${person?'':memoryActions(m,index)}</div>`;
}
let detailId=0;
async function loadMember(row) {
  const n=++detailId, version=generation;
  try {
    const params=new URLSearchParams({key:state.key,view:'member',member:row.userId,range:el('Span').value});
    const r=await request(endpoint+'?'+params);
    if (n!==detailId || version!==generation || row!==member || !r.detail) return;
    if (row.brief) {
      Object.assign(row,r.detail,{brief:false});
      renderMember(row.userId);
    } else {
      row.history=r.detail.history;
      renderCurve();
    }
  } catch(err) {if (n===detailId && version===generation) status(err.message,true);}
}
function renderMember(id) {
  member = state.members.find(m => m.userId === id);
  el('Member').value = member?.userId || '';
  el('MemberForm').hidden = !member;
  el('SimForm').hidden = !member;
  el('MemberForm').closest('article').hidden = !member;
  center.querySelector('[data-panel="relations"] details').hidden = !member;
  el('Result').textContent = '';
  trial++;
  el('Name').textContent = member ? member.name + ' · ' + member.relation + (member.isOwner ? ' · 主人 · 关系已锁定' : member.goodwill ? ' · 好脾气名单' : '') : '暂无匹配的成员';
  el('Dimensions').replaceChildren();
  el('Radar').replaceChildren();
  el('Facts').replaceChildren();
  el('Timeline').innerHTML = empty('暂无成员记忆');
  timeline = [];
  el('Behavior').innerHTML = member?.plan ? (member.plan.compound?'<p>复合情绪 · '+esc(member.plan.compound)+'</p>':'')+behaviorCard(member.plan) : empty('暂无行为预览');
  el('Repair').textContent = member?.repair?.reason || '';
  center.querySelector('[data-memory="add"]').disabled=!member;
  renderCurve();
  el('Layers').innerHTML=member && !member.brief && member.growth ? layers(member,state.global,state.mood) : '';
  el('MemberForm').inert=!!member?.brief;
  for (const control of center.querySelectorAll('#ecMemberForm button,[data-action="reset"],[data-action="remove"]'))
    control.disabled=!!member?.isOwner || !!member?.brief;
  if (!member) return;
  if (member.brief) {
    center.querySelector('[data-memory="add"]').disabled=true;
    el('Timeline').innerHTML=empty('正在载入成员经历…');
    void loadMember(member);
    return;
  }
  const values = {...member.bond, affinity:member.affinity, grudge:member.grudge};
  el('Radar').innerHTML = radar(values,Object.entries(dimensions));
  el('Dimensions').innerHTML = Object.entries(dimensions).map(([k,label]) =>
    field(['affinity','grudge'].includes(k) ? k : 'bond.'+k,label,values[k],k==='affinity'?-100:0,k==='grudge'?50:100)).join('');
  if (member.isOwner) for (const field of el('Dimensions').querySelectorAll('input')) field.disabled=true;
  const facts = [
    ['主动关心',member.noFollow?'已拒绝':'按话题边界'],
    ['媒体限制',Object.entries({art:'画作',sing:'唱歌',voice:'语音',sticker:'表情包'}).filter(([k])=>member.mediaLimits?.[k]).map(([,v])=>v).join('、') || '无'],
    ['今日好感', member.isOwner ? '满值锁定' : member.gainToday+' / '+state.settings.dailyGainCap],
    ...Object.entries(member.budget||{}).map(([k,b])=>['今日'+dimensions[k],b.used+' / '+b.max]),
    ['互动', member.interactions+' 次'],['最近记账',stamp(member.lastAt)],
    ['记仇记录',member.recentStrikes+' 条'],['最近记仇',stamp(member.lastStrikeAt)],
    ['情感记忆',(member.bond.memories.length+(member.episodes?.length||0))+' 条']
  ];
  el('Facts').innerHTML = facts.map(([label,value]) => '<div><dt>'+label+'</dt><dd>'+esc(value)+'</dd></div>').join('');
  timeline = [...member.bond.memories.map(m=>({...m,source:'bond'})),...(member.episodes||[])]
    .sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||b.at-a.at);
  if (timeline.length) el('Timeline').innerHTML = timeline.map((m,i)=>memoryRow(m,null,i)).join('');
}
function selectMembers(id) {
  const q = el('Query').value.trim().toLowerCase(), order = el('Order').value;
  const list = state.members.filter(m => (m.name+' '+m.userId).toLowerCase().includes(q)).sort((a,b)=>value(b,order)-value(a,order));
  el('Member').replaceChildren(...list.map(m=>new Option(m.name+' · '+m.userId+' · 好感 '+signed(m.affinity)+' / 记仇 '+m.grudge,m.userId)));
  el('Count').textContent = list.length ? list.length+' / '+state.members.length+' 人' : '未找到成员';
  const next = list.find(m => m.userId === id) || list[0];
  renderMember(next?.userId);
}
let eventFilter = 'all';
function eventScores(e) {
  return [['好感',e.affinityChange],['记仇',e.grudgeChange],['心情',e.delta??(Number.isFinite(e.after?.valence)&&Number.isFinite(e.before?.valence)?Math.round((e.after.valence-e.before.valence)*100)/100:null)]].map(([label,v])=>{
    const tone = !v ? '' : (label==='记仇' ? v<0 : v>0) ? 'good' : 'bad';
    return `<span>${label} <b class="${tone}">${Number.isFinite(v)?signed(v):'—'}</b></span>`;
  }).join('');
}
function eventMood(e) {
  const from=e.before, to=e.after;
  if (!from || !to) return '';
  const meter=m=>esc(m.label||'—')+(Number.isFinite(m.valence)?' '+signed(m.valence):'');
  const grid=from.mood && to.mood ? Object.entries(moods).map(([k,title])=>
    `<div><b>${title}</b> ${percent(from.mood[k])} → ${percent(to.mood[k])}</div>`).join('') : '';
  return `<div class="er-detail">心情　${meter(from)} → ${meter(to)}
    ${grid?`<div class="er-dims">${grid}</div>`:''}
    <div>旧版 ${esc(e.legacy??'—')} → V3 ${esc(e.current??'—')}　·　置信度 ${percent(e.confidence)}</div>
    ${e.reason?`<div>判定依据　${esc(e.reason)}</div>`:''}</div>`;
}
function renderEvents() {
  const channels={text:'文字',voice:'语音',sticker:'表情',sing:'唱歌',image:'图片'};
  const audiences={owner:'主人',guest:'群友',unknown:'对象不明'};
  const targets={self:'直接找她',other:'明确找别人',implicit:'按正文判断'};

  const events=state?.events || [];
  const cards=[];
  const comparison=el('Comparison');
  el('Events').before(comparison);
  for (const e of events) {
    const inbound=e.kind==='incoming';

    const action=inbound?'入站':channels[e.channel]||'回复';
    const id=e.userId||e.sender?.id;
    const who=[e.sender?.name,id && 'QQ '+id].filter(Boolean).join(' · ');
    const role=inbound?(e.owner?'主人':'群友'):audiences[e.audience]||'对象不明';
    const tags=(e.events||[]).map(item=>item.label).filter(Boolean);
    const intervention=e.trace?.intervention;
    if (intervention?.action) tags.unshift(intervention.action+' · '+intervention.count+' 人');
    const title=inbound ? tags.join('、') || ((e.empathy||e.diagnostics?.empathy)?'共情':'无情绪事件') :
      [role,e.voice?.label].filter(Boolean).join(' · ');
    const seq=e.seq==null?'':' · #'+e.seq;
    const search=[who,title,role,action+seq,e.reason,e.current,...(e.trace?.affinityNotes||[])].join(' ').toLowerCase();
    const meta=inbound ? [role,targets[e.addressed]].filter(Boolean).join(' · ') : '大肥鱼回复';
    const controls=[
      e.replayable && `<button data-trial="${esc(e.id)}">试算</button>`,
      e.canPreview ? `<button data-preview="${esc(e.id)}">预览撤销</button>` :
        e.correctable && `<button data-undo="${esc(e.id)}">撤销判定</button>`
    ].filter(Boolean).join('');
    const receipt=e.actual?.confirmed===true?'已确认':e.actual?.confirmed===false?'未确认':'回执未知';
    const detail=inbound ? eventMood(e)+(e.trace?decisionTrace(e):'') : e.actual?deliveryComparison(e):'';
    cards.push(`<article class="er-card ${inbound?'er-in':'er-out'}" data-row="${esc(e.id)}" data-search="${esc(search)}">
      <div class="er-line"><span class="er-type">${esc(action+seq)}</span><strong>${esc(who||meta)}</strong>
        ${who?`<span>${esc(meta)}</span>`:''}<time>${esc(stamp(e.at))}</time></div>
      <div class="er-body"><strong>${esc(title)}</strong>
        ${inbound?`<div class="er-scores">${eventScores(e)}</div>`:`<span class="${e.actual?.confirmed?'good':''}">${receipt}</span>`}</div>
      ${e.trace?.affinityNotes?.length?'<div class="er-reason">'+esc(e.trace.affinityNotes.join(' · '))+'</div>':''}
      ${e.invalidated?'<div class="bad">消息已撤回，快照作废。无法确认的分值已保留。</div>':''}
      ${controls||detail?`<div class="er-foot">${controls?`<div class="er-buttons">${controls}</div>`:''}
        ${detail?`<details><summary>${inbound?'情绪决策链与八维变化':'投递详情'}</summary>${detail}</details>`:''}</div>`:''}
      </article>`);
  }
  el('Events').innerHTML=cards.join('')||empty('该群近期还没有回放记录。');
  filterEvents();
  if (comparison.textContent) {
    const row=[...el('Events').children].find(n=>n.dataset.row===comparison.dataset.event);
    if (row) row.append(comparison);
    else comparison.replaceChildren();
  }
}
function filterEvents() {
  const query=el('FindEvent').value.trim().toLowerCase();
  const events=state?.events || [];
  let count=0;
  el('Events').querySelectorAll('.er-card').forEach((row,i)=>{
    const e=events[i];
    const match=eventFilter==='score' ? (e.affinityChange || e.grudgeChange || e.delta) :
      eventFilter==='limits' ? (e.trace?.limited || e.trace?.repeated || e.trace?.events?.some(v=>v.fatigue<1) || e.trace?.affinityNotes?.some(n=>/额度|上限|增长放缓/.test(n))) :
      eventFilter==='review' ? (e.invalidated || e.uncertain || e.confidence<0.65 || e.affinityChange<=-10 || e.actual?.confirmed===false) :
      eventFilter==='all' || eventFilter===e.kind;
    row.hidden=!match || !row.dataset.search.includes(query);
    if (!row.hidden) count++;
    else row.querySelectorAll('details[open]').forEach(d=>d.open=false);
  });
  el('NoMatch').hidden=!events.length || count>0;
  el('EventCount').textContent=`${count} / ${events.length} 条　·　近 6 小时，最多 50 条`;
}
el('Filters').addEventListener('click',event=>{
  const btn=event.target.closest('[data-filter]');
  if (!btn) return;
  eventFilter=btn.dataset.filter;
  for (const b of el('Filters').children) b.setAttribute('aria-pressed',String(b===btn));
  filterEvents();
});
el('FindEvent').addEventListener('input',filterEvents);
function trialSummary(title,e) {
  const events=(e.events||[]).map(v=>`${v.label} · 权重 ${v.weight??'—'} · 衰减 ${v.fatigue??'—'}`).join('、');
  return `<div><b>${title}</b><div>${esc(events||'无情绪事件')}</div><div>${esc(e.before?.label||'—')} ${esc(e.before?.valence)} → ${esc(e.after?.label||'—')} ${esc(e.after?.valence)}</div><div class="er-scores">${eventScores(e)}</div></div>`;
}

async function request(path,body) {
  const result = await api(path,body ? 'POST' : 'GET',body);
  if (!result.ok) throw Error(result.error || '操作失败');
  return result;
}
async function refresh(key = '',notice = '',auto = false) {
  const prior = state;
  const priorUser = member;
  const seq = trial;
  const version = ++generation;
  if (!auto) trial++;
  const switching = key && key !== state?.key;
  if (!auto) el('Content').inert = true;
  el('Refresh').disabled = true;
  if (switching) el('Content').hidden = true;
  if (!auto) status('正在读取…');
  try {
    const params=new URLSearchParams({view:'summary',period:el('Range').value,range:el('Span').value});
    if (key) params.set('key',key);
    if (!switching && member) params.set('member',member.userId);
    if (auto && state?.stamp) params.set('since',state.stamp);
    const next = await request(endpoint+'?'+params);
    if (version !== generation) return;
    if (auto && (!canRefresh() || seq!==trial)) return;
    if (next.unchanged) return;
    const same = next.key === state?.key;
    state = next;
    el('Group').replaceChildren(...next.groups.map(k=>new Option('群 '+k.slice(6),k)));
    el('Group').value = next.key || '';
    el('Mode').textContent = next.settings.enabled ? (next.settings.v31 && next.settings.mode==='v3'?(next.settings.v32?'V3.4 计分':'V3.1 计分'):modes[next.settings.mode]) : '已停用';
    renderSettings(next.settings);
    if (!auto) {
      el('Result').replaceChildren();
      el('Comparison').replaceChildren();
    }
    if (!same) {
      el('FindEvent').value='';
      eventFilter='all';
      for (const b of el('Filters').children) b.setAttribute('aria-pressed',String(b.dataset.filter==='all'));
      el('Text').value = el('Query').value = '';
      center.querySelectorAll('details').forEach(d => d.open = false);
    }
    if (next.key) {
      renderMood();
      renderEvents();
      const saved = auto ? [...el('Result').childNodes] : [];
      selectMembers(same ? member?.userId : null);
      if (auto && priorUser?.userId===member?.userId) el('Result').replaceChildren(...saved);
      if (auto) {
        highlight('Mood',next.mood,prior.mood);
        highlight('Radar',member?.history?.at(-1),priorUser?.history?.at(-1));
      }
      const unresolved = next.members.flatMap(m=>m.bond.memories.filter(x=>x.type==='conflict' && !x.resolved)
        .map(x=>({memory:x,person:m}))).sort((a,b)=>b.memory.at-a.memory.at);
      el('Conflicts').innerHTML = unresolved.map(x=>memoryRow(x.memory,x.person)).join('') || empty('没有待解决的冲突');
    } else member = null;
    showPane(pane);
    el('Content').hidden = false;
    status(notice || '更新于 '+new Date().toLocaleTimeString());
  } catch (err) {
    if (version !== generation) return;
    el('Group').value = state?.key || '';
    el('Content').hidden = !state;
    status((notice ? notice+'，刷新失败。' : '')+err.message+(state?'，当前显示上次读数。':''),true);
  } finally {
    if (version === generation) {
      el('Content').inert = false;
      el('Refresh').disabled = false;
    }
  }
}
export function openEmotionCenter() {
  if (!saving && !edited() && !el('Refresh').disabled) return refresh(state?.key);
}
function discard() {
  return !edited() || confirm('有尚未保存的修改，确定放弃并重新读取吗？');
}
el('Group').onchange = () => {
  if (discard()) void refresh(el('Group').value);
  else el('Group').value = state?.key || '';
};
el('Refresh').onclick = () => { if (discard()) void refresh(state?.key); };
function leaveMember() {
  if (!dirty(el('MemberForm')) || confirm('放弃当前成员尚未保存的数值吗？')) return true;
  el('Member').value = member?.userId || '';
  el('Query').value = '';
  return false;
}
el('Member').onchange = () => { if (leaveMember()) renderMember(el('Member').value); };
el('Query').oninput = el('Order').onchange = () => {
  if (leaveMember()) selectMembers(member?.userId);
};
async function save(path,body,notice,form) {
  if (saving) return;
  if (['MemberForm','SettingsForm','MoodForm'].some(n => el(n)!==form && dirty(el(n))) &&
      !confirm('保存后将刷新页面，其他区域未保存的修改会丢失。继续吗？')) return;
  const key = state.key;
  saving = true;
  center.inert = true;
  trial++;
  status('正在保存…');
  try {
    await request(path,body);
    await refresh(key,notice);
  } catch (err) { status(err.message,true); }
  finally { center.inert = false; saving = false; }
}
function submit(id,callback) {
  el(id).onsubmit = event => {
    event.preventDefault();
    callback(event.currentTarget);
  };
}
submit('MoodForm', form => {
  const mood = changes(form);
  if (!Object.keys(mood).length) return status('心情数值没有变化');
  void save('/api/socialV2/mood',{key:state.key,mood},'已更新心情',form);
});
submit('MemberForm', form => {
  const patch = changes(form);
  if (!Object.keys(patch).length) return status('关系数值没有变化');
  if (patch.grudge === 0 && !confirm('清零记仇会同时解决该成员的未结冲突，继续吗？')) return;
  void save('/api/socialV2/relation',{key:state.key,userId:member.userId,action:'edit',...patch},'已更新关系',form);
});
submit('SettingsForm', form => {
  const patch = changes(form);
  if (el('Unified').checked !== state.settings.v32) patch.v32=el('Unified').checked;
  if (el('Enhanced').checked !== state.settings.v31) patch.v31=el('Enhanced').checked;
  if (el('Enabled').checked !== state.settings.enabled) patch.enabled = el('Enabled').checked;
  if (el('Engine').value !== state.settings.mode) patch.mode = el('Engine').value;
  if (!Object.keys(patch).length) return status('引擎参数没有变化');
  if (confirm('保存全局参数并立即应用到所有群聊吗？'))
    void save(endpoint,{action:'settings',patch},'全局参数已生效',form);
});
submit('SimForm',async () => {
  const text = el('Text').value.trim();
  if (!member || !text) return status('请输入模拟消息',true);
  const id = ++trial;
  el('Result').textContent = '试算中…';
  try {
    const r = await request(endpoint,{key:state.key,action:'simulate',userId:member.userId,text,stepMinutes:el('Step').valueAsNumber,
      compare:el('Compare').value,draft:changes(el('SettingsForm'))});
    if (id !== trial) return;
    el('Result').textContent = `旧版 ${r.legacy} → V3 ${r.current}\n${r.reason} · 置信度 ${percent(r.confidence)} · 心情变化 ${signed(r.delta)}\n试算后好感 ${r.affinity ?? member.affinity} · 记仇 ${r.grudge ?? member.grudge}`;
    if (r.rows?.length>1 || r.comparison) el('Result').textContent = r.rows.map((v,i)=>
      '第 '+(i+1)+' 轮 · '+v.userId+' · '+v.current+' · '+v.reason+' · 心情 '+signed(v.delta)+' · 好感 '+(v.affinity??'—')+' · 记仇 '+(v.grudge??'—')+
      ' · '+(v.plan?.compound || v.plan?.mood || '平静')+(r.comparison?'\n对照 · '+r.comparison[i].current+' · 好感 '+(r.comparison[i].affinity??'—')+' · '+(r.comparison[i].plan?.compound || r.comparison[i].plan?.mood || '平静'):'')).join('\n');
    if (r.plan) el('Result').insertAdjacentHTML('beforeend',behaviorCard(r.plan));
  } catch (err) { if (id === trial) el('Result').textContent = err.message; }
});
async function replay(eventId,button) {
  if (!el('Gain').reportValidity()) return;
  const id = ++trial;
  const params = new URLSearchParams({key:state.key,eventId});
  if (el('Gain').value) params.set('gain',el('Gain').value);
  if (el('Window').value) params.set('window',el('Window').value);
  el('Comparison').dataset.event=eventId;
  button.closest('.er-card').append(el('Comparison'));
  el('Comparison').textContent = '试算中…';
  try {
    const r = await request('/api/socialV2/emotion-replay?'+params);
    if (id !== trial) return;
    el('Comparison').innerHTML=trialSummary('当时计分',r.recorded)+trialSummary('本次试算',r.replayed);
  } catch (err) { if (id === trial) el('Comparison').textContent = err.message; }
}
center.addEventListener('click',event => {
  const button = event.target.closest('button');
  if (!button || saving) return;
  const {pane:tab,paneLink,person,action,undo,trial:eventId} = button.dataset;
  if (tab || paneLink) return showPane(tab || paneLink);
  if (person && leaveMember()) {
    el('Query').value = '';
    selectMembers(person);
    showPane('relations');
  }
  if (eventId) return void replay(eventId,button);
  if (button.dataset.preview) {
    el('ScoresOnly').checked=false;
    el('UndoDialog').showModal();
    return void previewRemoval(state.key,button.dataset.preview);
  }
  if (undo && confirm('撤销该判定对心情、关系和记忆的影响吗？'))
    return void save(endpoint,{key:state.key,action:'undo',id:undo},'判定已撤销');
  if (action === 'baseline' && confirm('恢复当前群的基准心情并清空即时反应与重复窗口吗？'))
    return void save('/api/socialV2/mood',{key:state.key,reset:true},'心情已恢复基准');
  const prompts = {
    soothe:'降低该成员的怒气、受伤感和记仇，保留冲突修复进度',
    forgive:'清空记仇并解决冲突，保留好感和记忆',
    reset:'重置八项关系数值并解决冲突，保留记忆与互动历史',
    remove:'永久删除本群关系及全部情感记忆，无法撤销'
  };
  if (member && prompts[action] && confirm(`${member.name}（${member.userId}） · ${prompts[action]}。确认操作吗？`))
    void save('/api/socialV2/relation',{key:state.key,userId:member.userId,action,confirmRemove:action==='remove'},'成员记录已更新');
});

function meter(title,n) {
  return '<div class="ec-meter"><span>'+title+'</span><progress max="1" value="'+Number(n)+'"></progress>'+percent(n)+'</div>';
}
const value = (row,key)=>row[key] ?? row.bond[key] ?? 0;
function renderRanking() {
  const k=el('Rank').value;
  el('Ranking').innerHTML=state.members.slice().sort((a,b)=>value(b,k)-value(a,k)).slice(0,8)
    .map((m,i)=>'<button data-person="'+esc(m.userId)+'"><span>'+(i+1)+'　'+esc(m.name)+'</span><strong>'+Number(value(m,k))+'</strong></button>').join('') || empty('暂无排名');
}
function renderCurve() {
  el('Curve').innerHTML=trendChart(member?.history,el('Span').value,el('Metric').value,state.at);
}
el('Rank').onchange=renderRanking;
el('Range').onchange=async()=>{
  const data=state,period=el('Range').value;
  try {
    const r=await request(endpoint+'?'+new URLSearchParams({view:'summary',period,key:data.key}));
    if (state===data && el('Range').value===period) {
      state.history=r.history;
      el('Trend').innerHTML=trendChart(r.history,period,'valence',r.at);
    }
  } catch (err) {status(err.message,true);}
};
el('Metric').onchange=renderCurve;
el('Span').onchange=()=>{renderCurve();if (member) void loadMember(member);};

function memoryActions(m,i) {
  const button=(op,label)=>'<button data-memory="'+op+'" data-index="'+i+'">'+label+'</button>';
  const lifecycle=m.id && m.type!=='manual';
  const tag=({pending:'待跟进',completed:'已完成',cancelled:'已取消',blocked:'不再提起'})[m.status]||'';
  return '<div class="ec-actions">'+tag+(lifecycle && !m.locked ?
    (m.status==='pending'?button('completed','完成')+button('cancelled','取消跟进'):button('pending','重新开启'))+
    (m.status==='blocked'?'':button('blocked','不再提起')):'')+(m.locked?button('lock','解锁'):
    button('edit','编辑')+button('pin',m.pinned?'取消置顶':'置顶')+button('lock','锁定')+button('delete','删除'))+'</div>';
}
center.addEventListener('click', async event=>{
  const btn=event.target.closest('[data-memory],[data-archive]');
  if (!btn || saving || !state?.key) return;
  const {memory,index,archive}=btn.dataset, key=state.key;
  if (memory && member) {
    const m=timeline[Number(index)];
    const patch={action:memory==='delete'?'delete':memory==='add'?'add':'edit',
      source:m?.source,id:m?.id,type:m?.type,at:m?.at,messageId:m?.messageId};
    if (['pending','completed','cancelled','blocked'].includes(memory)) {
      if (memory==='pending' && !confirm('确认当事人同意重新提起此话题吗？')) return;
      patch.action='status'; patch.status=memory;
    }
    if (memory==='delete' && !confirm('删除这条记忆吗？关系分数保持不变。')) return;
    if (memory==='edit' || memory==='add') {
      const limit=m?.source==='bond'?48:60;
      const summary=prompt('输入管理摘要，最多 '+limit+' 字。编辑后仅供管理查看。',m?.summary||'')?.trim();
      if (!summary) return;
      if (summary.length>limit) return status('摘要超过 '+limit+' 字',true);
      patch.summary=summary;
    }
    if (memory==='pin') patch.pinned=!m.pinned;
    if (memory==='lock') patch.locked=!m.locked;
    return save(endpoint,{key,userId:member.userId,action:'memory',patch},'记忆已更新');
  }
  if (archive==='export') {
    try {
      const r=await request(endpoint,{key,action:archive});
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([JSON.stringify(r.data,null,2)],{type:'application/json'}));
      link.download='emotion-'+key.slice(6)+'-'+Date.now()+'.json';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    } catch(err) {status(err.message,true);}
  } else if (archive==='backup') void save(endpoint,{key,action:archive},'备份已创建');
  else if (archive==='restore' && el('Versions').value && confirm('确定将群 '+key.slice(6)+' 恢复到 '+el('Versions').selectedOptions[0].text+' 吗？将覆盖本群情绪和关系，当前版本会自动备份。'))
    void save(endpoint,{key,action:archive,id:el('Versions').value,confirm:true},'已恢复并备份前一版本');
});

function showDiff() {
  const list=[];
  for (const input of el('SettingsForm').querySelectorAll('[data-field]')) {
    if (input.valueAsNumber!==Number(input.defaultValue))
      list.push(input.parentElement.textContent+' '+input.defaultValue+' → '+input.value);
  }
  if (el('Engine').value!==state.settings.mode) list.push(modes[state.settings.mode]+' → '+modes[el('Engine').value]);
  for (const [id,k,label] of [['Enabled','enabled','情绪系统'],['Enhanced','v31','V3.1'],['Unified','v32','统一结算']])
    if (el(id).checked!==state.settings[k]) list.push(label+(el(id).checked?'启用':'停用'));
  el('Diff').textContent=list.length?'待保存 · '+list.join('，'):'';
}
el('SettingsForm').oninput=showDiff;
el('Preset').onchange=()=>{
  const preset=el('Preset').value;
  if (!preset) return;
  const defaults=state.defaults || state.settings;
  const cfg=structuredClone(defaults);
  const values={warm:{empathy:76,tolerance:65,shyness:60},calm:{stability:80,sensitivity:35,tolerance:70},active:{energy:78,pride:64,shyness:35}};
  Object.assign(cfg.traits,values[preset]);
  for (const input of el('SettingsForm').querySelectorAll('[data-field]'))
    input.value=input.dataset.field.split('.').reduce((data,k)=>data[k],cfg);
  el('Engine').value=cfg.mode;
  el('Enhanced').checked=cfg.v31;
  el('Unified').checked=cfg.v32;
  el('Enabled').checked=cfg.enabled;
  showDiff();
};
let undoRequest=0;
async function previewRemoval(key,id) {
  const seq=++undoRequest, scoresOnly=el('ScoresOnly').checked;
  const apply=el('ApplyUndo'),notice=el('UndoNotice'),list=el('UndoChanges');
  apply.disabled=true;
  el('ScoresOnly').disabled=true;
  list.replaceChildren();
  notice.textContent='正在核对快照并重算后续互动…';
  try {
    const {changes,stamp}=await request(endpoint,{key,id,action:'previewUndo',scoresOnly});
    if (seq!==undoRequest || state.key!==key) return;
    const reopen=changes.some(c=>c.reopened?.length);
    notice.textContent='涉及 '+changes.length+' 位成员。'+(scoresOnly?'仅调整两项评分及好感额度。此条及后续相关快照将失效。':
      reopen?'注意，以下操作会解除部分拒绝设置。':'确认后会同步更新相关记忆和关系。');
    list.innerHTML=changes.map(c=>`<article><strong>${esc(state.members.find(m=>m.userId===c.userId)?.name||'成员')} · ${esc(c.userId)}</strong>
      <div>好感 ${esc(c.before[0])} → ${esc(c.after[0])}　记仇 ${esc(c.before[1])} → ${esc(c.after[1])}</div>
      ${(c.details||[]).map(v=>'<div class="'+(v.includes('解除限制')?'ec-danger':'')+'">'+esc(v)+'</div>').join('')}</article>`).join('');
    apply.disabled=false;
    apply.onclick=()=>{
      if (key!==state.key || seq!==undoRequest) return;
      el('UndoDialog').close();
      void save(endpoint,{key,id,action:'applyUndo',stamp,scoresOnly},scoresOnly?'已纠正评分':'已撤销并重算');
    };
  } catch(err) { if (seq===undoRequest) notice.textContent=err.message; }
  finally { if (seq===undoRequest) el('ScoresOnly').disabled=false; }
  el('ScoresOnly').onchange=()=>previewRemoval(key,id);
}
el('CancelUndo').onclick=()=>el('UndoDialog').close();
el('UndoDialog').onclose=()=>{undoRequest++;};
function canRefresh() {
  return !el('UndoDialog').open && state?.key && el('Live').checked && !saving && !document.hidden && center.getClientRects().length &&
    !edited() && !center.querySelector('input:focus,textarea:focus,select:focus,[data-panel] button:focus,#ecEvents details[open]') &&
    ![el('Result'),el('Comparison')].some(n=>n.textContent==='试算中…');
}
function highlight(id,a,b) {
  if (JSON.stringify(a)===JSON.stringify(b)) return;
  el(id).classList.add('ec-updated');
  setTimeout(()=>el(id).classList.remove('ec-updated'),1900);
}
setInterval(()=>{if (!el('Refresh').disabled && canRefresh()) void refresh(state.key,'',true);},10000);

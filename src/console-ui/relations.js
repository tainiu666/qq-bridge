import { api } from './api.js';
import { esc, fmtAgoMs } from './display.js';

const emotionReplayPanel = document.getElementById('emotionReplayPanel');
const emotionReplayGroup = document.getElementById('emotionReplayGroup');
const emotionReplayStatus = document.getElementById('emotionReplayStatus');
const emotionReplayRows = document.getElementById('emotionReplayRows');
const emotionReplayComparison = document.getElementById('emotionReplayComparison');
const emotionReplayRoute = '/api/socialV2/emotion-replay';
let emotionReplayRequest = 0;

function emotionResultText(entry) {
  const events = entry.events.map(event => `${event.label}（权重 ${event.weight}，重复衰减 ${event.fatigue}）`).join('、');
  const signed = value => value > 0 ? '+' + value : String(value);
  return `${events || '无情绪事件'} · ${entry.before.label} ${entry.before.valence} → ${entry.after.label} ${entry.after.valence} · 好感 ${signed(entry.affinityChange)} · 记仇 ${signed(entry.grudgeChange)}`;
}

async function refreshEmotionReplay() {
  const version = ++emotionReplayRequest;
  emotionReplayComparison.hidden = true;
  const previous = emotionReplayGroup.value;
  emotionReplayStatus.textContent = '读取中…';
  try {
    const keys = await api(emotionReplayRoute);
    if (!keys.ok) throw new Error(keys.error || '读取失败');
    if (version !== emotionReplayRequest) return;
    const choices = previous && !keys.keys.includes(previous) ? [previous, ...keys.keys] : keys.keys;
    const selected = previous || choices[0] || '';
    emotionReplayGroup.replaceChildren(new Option('选择群聊', ''), ...choices.map(key => new Option(key, key)));
    emotionReplayGroup.value = selected;
    if (!selected) {
      emotionReplayRows.replaceChildren();
      emotionReplayStatus.textContent = '本次启动后还没有可看的群聊情绪记录。';
      return;
    }
    const data = await api(emotionReplayRoute + '?' + new URLSearchParams({ key: selected }));
    if (!data.ok) throw new Error(data.error || '读取失败');
    if (version !== emotionReplayRequest) return;
    emotionReplayStatus.textContent = data.entries.length
      ? `最近 ${data.entries.length} 条 · 选择一条入站记录可在同一快照上试算。`
      : '该群在本次桥接启动后还没有回放记录。';
    const channels = { text: '文字', voice: '语音', sticker: '表情' };
    const audiences = { owner: '主人', guest: '群友', unknown: '对象不明' };
    const addressed = { self: '直接找她', other: '明确找别人', implicit: '按正文判断' };
    // 入站行标发信人（昵称 + QQ），回复行标「回给谁」，两条方向不能混。
    const senderText = (entry, incoming) => {
      const sender = entry.sender;
      const id = sender?.id ? 'QQ ' + sender.id : '';
      if (!incoming) return id ? '回给 ' + id : '';
      return [sender?.name || '', id].filter(Boolean).join(' · ');
    };
    emotionReplayRows.innerHTML = '<table><thead><tr><th>时间</th><th>消息</th><th>情绪与对象</th><th>对比</th></tr></thead><tbody>'
      + data.entries.map(entry => {
        const incoming = entry.kind === 'incoming';
        const action = incoming ? '入站 · ' + (entry.owner ? '主人' : '群友') : channels[entry.channel] || '回复';
        const sender = senderText(entry, incoming);
        const detail = incoming ? (addressed[entry.addressed] || '') + ' · ' + emotionResultText(entry)
          : (audiences[entry.audience] || '对象不明') + (entry.voice ? ' · ' + entry.voice.label : '');
        const message = `${esc(action)}${entry.seq ? ' · #' + esc(entry.seq) : ''}`
          + (sender ? `<div class="emotion-sender">${esc(sender)}</div>` : '');
        return `<tr><td>${esc(new Date(entry.at).toLocaleTimeString())}</td><td>${message}</td><td>${esc(detail)}</td><td>${entry.replayable ? `<button class="small" type="button" data-emotion-event="${esc(entry.id)}">试算</button>` : '—'}</td></tr>`;
      }).join('') + '</tbody></table>';
  } catch (error) {
    if (version !== emotionReplayRequest) return;
    emotionReplayRows.replaceChildren();
    emotionReplayStatus.textContent = error.message || '读取失败';
  }
}

emotionReplayPanel.addEventListener('toggle', () => { if (emotionReplayPanel.open) refreshEmotionReplay(); });
emotionReplayGroup.addEventListener('change', refreshEmotionReplay);
document.getElementById('emotionReplayRefresh').addEventListener('click', refreshEmotionReplay);

const moodListRows = document.getElementById('moodListRows');
const moodListStatus = document.getElementById('moodListStatus');
const moodDimensions = { joy: '开心', anger: '生气', hurt: '委屈', shy: '害羞', lust: '欲望', tired: '疲惫', bored: '无聊', smug: '得意' };
let moodListRequest = 0;

function signedMood(value) {
  const rounded = Number(value.toFixed(2));
  return (rounded > 0 ? '+' : '') + rounded.toFixed(2);
}

async function refreshMoodList() {
  const request = ++moodListRequest;
  moodListStatus.textContent = '读取心情…';
  try {
    const data = await api('/api/socialV2/moods');
    if (request !== moodListRequest) return;
    if (!data.ok) throw new Error(data.error || '读取失败');
    if (!data.enabled || !data.groups.length) {
      moodListRows.replaceChildren();
      moodListStatus.textContent = data.enabled ? '暂无群聊。' : '情绪功能已关闭。';
      return;
    }
    const open = new Set([...moodListRows.querySelectorAll('details[open]')].map(row => row.dataset.moodKey));
    moodListStatus.textContent = `${data.groups.length} 个群聊 · 更新于 ${new Date(data.at).toLocaleTimeString()}`;
    moodListRows.innerHTML = data.groups.map(group => {
      const score = Math.max(-1, Math.min(1, Number(group.valence) || 0));
      const tone = score >= 0.35 ? 'warm' : score <= -0.15 ? 'cold' : 'neutral';
      const strength = group.mode === 'calm' ? '平稳' : ['轻度', '中度', '强烈'][group.band];
      const elapsed = group.lastMessageAt ? fmtAgoMs(Math.max(0, data.at - group.lastMessageAt)) : '';
      const activity = elapsed ? (elapsed === '刚刚' ? '刚刚收到消息' : elapsed + '前收到消息') : '暂无消息记录';
      const changes = group.recent ? group.recent.labels.join('、') + ' · 心情值 ' + signedMood(group.recent.delta) : '本次启动后暂无计分事件';
      const scoreText = signedMood(score);
      return `<details class="mood-row" data-mood-key="${esc(group.key)}" data-tone="${tone}" ${open.has(group.key) ? 'open' : ''}>
        <summary>
          <span class="mood-identity"><strong>群 ${esc(group.key.slice(6))}</strong><span class="meta">${esc(activity)}</span></span>
          <span class="mood-current"><strong>${esc(group.label)}</strong><span class="meta">${esc(strength)}</span></span>
          <span class="mood-score" title="心情值，范围 −1 到 +1"><span class="mood-meter" aria-hidden="true"><span style="left:${50 + Math.min(0, score) * 50}%;width:${Math.abs(score) * 50}%"></span></span><span aria-label="心情值 ${scoreText}">${scoreText}</span></span>
        </summary>
        <div class="mood-detail">
          <div class="mood-dimensions">${Object.entries(moodDimensions).map(([key, label]) => {
            const level = Math.max(0, Math.min(1, Number(group.mood?.[key]) || 0));
            return `<div class="mood-dimension"><span>${label}</span><progress value="${level}" max="1" aria-label="${label}"></progress><span>${level.toFixed(2)}</span></div>`;
          }).join('')}</div>
          <details class="mood-manual"><summary>手动调节心情（0 到 1）</summary>
            <div class="mood-manual-grid">${Object.entries(moodDimensions).map(([dim, label]) => `<label>${label}<input type="number" min="0" max="1" step="0.05" aria-label="${label}" data-mood-input="${dim}" value="${Math.max(0, Math.min(1, Number(group.mood?.[dim]) || 0)).toFixed(2)}"></label>`).join('')}</div>
            <div class="row" style="margin-top:8px">
              <button type="button" class="small" data-mood-save="${esc(group.key)}">保存心情</button>
              <button type="button" class="small" data-mood-reset="${esc(group.key)}">回到基准</button>
              <span class="meta" data-mood-msg="${esc(group.key)}"></span>
            </div>
          </details>
          <div class="mood-detail-footer">
            <span class="meta">${esc(changes)}</span>
            ${group.replayAvailable ? `<button type="button" class="small" data-mood-replay="${esc(group.key)}">查看回放</button>` : ''}
          </div>
        </div>
      </details>`;
    }).join('');
  } catch (error) {
    if (request !== moodListRequest) return;
    moodListStatus.textContent = (error.message || '读取失败') + (moodListRows.children.length ? '，当前显示上次读数。' : '，可点击刷新重试。');
  }
}

document.getElementById('moodListRefresh').addEventListener('click', refreshMoodList);
moodListRows.addEventListener('click', async event => {
  const saveBtn = event.target.closest('[data-mood-save]');
  const resetBtn = event.target.closest('[data-mood-reset]');
  if (!saveBtn && !resetBtn) return;
  const row = event.target.closest('details[data-mood-key]');
  const msg = row?.querySelector('[data-mood-msg]');
  const key = saveBtn ? saveBtn.dataset.moodSave : resetBtn.dataset.moodReset;
  if (!key) return;
  const body = { key };
  if (saveBtn) {
    body.mood = {};
    for (const input of row?.querySelectorAll('[data-mood-input]') || []) {
      const value = Number(input.value);
      if (!Number.isFinite(value)) { if (msg) msg.textContent = '数字不合法'; return; }
      body.mood[input.dataset.moodInput] = value;
    }
  } else {
    body.reset = true;
  }
  if (msg) msg.textContent = '保存中…';
  try {
    const data = await api('/api/socialV2/mood', 'POST', body);
    if (!data.ok) throw new Error(data.error || '保存失败');
    await refreshMoodList();
    const again = moodListRows.querySelector('details[data-mood-key="' + key + '"] [data-mood-msg]');
    if (again) again.textContent = body.reset ? '已回到基准' : '已保存';
  } catch (error) {
    if (msg) msg.textContent = error.message || '保存失败';
  }
});
moodListRows.addEventListener('click', event => {
  const button = event.target.closest('[data-mood-replay]');
  if (!button) return;
  const key = button.dataset.moodReplay;
  if (![...emotionReplayGroup.options].some(option => option.value === key)) emotionReplayGroup.add(new Option(key, key));
  emotionReplayGroup.value = key;
  if (emotionReplayPanel.open) refreshEmotionReplay();
  else emotionReplayPanel.open = true;
  emotionReplayPanel.querySelector('summary').focus();
  emotionReplayPanel.scrollIntoView({ block: 'start', behavior: 'instant' });
});

const relationPanel = document.getElementById('relationListPanel');
const relationGroup = document.getElementById('relationListGroup');
const relationSearch = document.getElementById('relationListSearch');
const relationSort = document.getElementById('relationListSort');
const relationStatus = document.getElementById('relationListStatus');
const relationRows = document.getElementById('relationListRows');
let relationRequest = 0;
let relationData = null;

function renderRelationList() {
  if (!relationData) return;
  const { key, members, dailyGainCap, strongThreshold, enabled } = relationData;
  const query = relationSearch.value.trim().toLocaleLowerCase();
  const compare = {
    affinity: (a, b) => b.affinity - a.affinity,
    grudge: (a, b) => b.grudge - a.grudge,
    recent: (a, b) => b.lastAt - a.lastAt
  }[relationSort.value];
  const visible = members.filter(row => !query || row.name.toLocaleLowerCase().includes(query) || row.userId.includes(query));
  visible.sort((a, b) => compare(a, b) || b.lastAt - a.lastAt || a.userId.localeCompare(b.userId));
  const open = new Set([...relationRows.querySelectorAll('details[open]')].map(row => row.dataset.relationId));
  const paused = enabled ? '' : ' · 情绪功能已关闭';
  relationStatus.textContent = (!key ? '暂无群聊。' : members.length === 0 ? '这个群还没有群友关系记录。'
    : visible.length === 0 ? '没有符合搜索条件的群友。' : `${visible.length} / ${members.length} 位已记录群友`) + paused;
  const since = at => at ? new Date(at).toLocaleString() : '暂无';
  relationRows.innerHTML = visible.map(member => {
    const score = Math.max(-100, Math.min(100, member.affinity));
    const tone = score < 0 ? 'cold' : score > 0 ? 'warm' : 'neutral';
    const strength = Math.max(0, Math.min(100, member.grudge / Math.max(1, strongThreshold) * 100));
    const identity = [member.relation, member.isOwner && '主人', member.goodwill && '好脾气名单'].filter(Boolean).join(' · ');
    return `<details class="mood-row relation-row" data-tone="${tone}" data-relation-id="${esc(member.userId)}" ${open.has(member.userId) ? 'open' : ''}>
      <summary>
        <span class="mood-identity"><strong>${esc(member.name)}</strong><span class="meta">${esc(identity)}</span></span>
        <span class="relation-metric" title="好感，范围 −100 到 +100">
          <span class="meta">好感</span>
          <span class="mood-score"><span class="mood-meter" aria-hidden="true"><span style="left:${50 + Math.min(0, score) / 2}%;width:${Math.abs(score) / 2}%"></span></span><span>${signedMood(score)}</span></span>
        </span>
        <span class="relation-metric" title="红条填满时达到记恨阈值，旁边显示实际分数">
          <span class="meta">记仇 · ${esc(member.grudgeLabel)}</span>
          <span class="mood-score"><span class="mood-meter relation-grudge-meter" aria-hidden="true"><span style="left:0;width:${strength}%"></span></span><span>${member.grudge.toFixed(1)}</span></span>
        </span>
      </summary>
      <div class="mood-detail">
        <dl class="relation-facts">
          <div><dt>QQ 号</dt><dd>${esc(member.userId)}</dd></div>
          <div><dt>今日好感增量 / 每日上限</dt><dd>${member.gainToday.toFixed(2)} / ${dailyGainCap}</dd></div>
          <div><dt>已记录互动</dt><dd>${member.interactions} 次</dd></div>
          <div><dt>最近记账</dt><dd>${esc(since(member.lastAt))}</dd></div>
          <div><dt>保留的记仇事件</dt><dd>${member.recentStrikes} 条</dd></div>
          <div><dt>最近记仇</dt><dd>${esc(since(member.lastStrikeAt))}</dd></div>
        </dl>
        <div class="relation-manual">
          <label>好感 <input type="number" min="-100" max="100" step="1" aria-label="好感" data-relation-affinity value="${score}"></label>
          <label>记仇 <input type="number" min="0" max="50" step="0.5" aria-label="记仇" data-relation-grudge value="${member.grudge.toFixed(1)}"></label>
          <button type="button" class="small" data-relation-save="${esc(member.userId)}">保存数值</button>
          <button type="button" class="small" data-relation-remove="${esc(member.userId)}">删除记录</button>
          <span class="meta" data-relation-msg="${esc(member.userId)}"></span>
        </div>
      </div>
    </details>`;  }).join('');
}

async function refreshRelationList() {
  const request = ++relationRequest;
  const key = relationGroup.value;
  relationStatus.textContent = '读取群友关系…';
  if (relationData?.key !== key) {
    relationData = null;
    relationRows.replaceChildren();
  }
  try {
    const query = key ? '?' + new URLSearchParams({ key }) : '';
    const data = await api('/api/socialV2/relations' + query);
    if (request !== relationRequest) return;
    if (!data.ok) throw new Error(data.error || '读取失败');
    relationData = data;
    relationGroup.replaceChildren(new Option('选择群聊', ''), ...data.groups.map(group => new Option('群 ' + group.slice(6), group)));
    relationGroup.value = data.key || '';
    renderRelationList();
  } catch (error) {
    if (request !== relationRequest) return;
    relationStatus.textContent = (error.message || '读取失败') + (relationData ? '，当前显示上次读数。' : '，可点击刷新重试。');
  }
}

relationPanel.addEventListener('toggle', () => { if (relationPanel.open) refreshRelationList(); });
relationGroup.addEventListener('change', refreshRelationList);
relationSearch.addEventListener('input', renderRelationList);
relationSort.addEventListener('change', renderRelationList);
document.getElementById('relationListRefresh').addEventListener('click', refreshRelationList);
relationRows.addEventListener('click', async event => {
  const saveBtn = event.target.closest('[data-relation-save]');
  const delBtn = event.target.closest('[data-relation-remove]');
  if (!saveBtn && !delBtn) return;
  const row = event.target.closest('details[data-relation-id]');
  const msg = row?.querySelector('[data-relation-msg]');
  const userId = saveBtn ? saveBtn.dataset.relationSave : delBtn.dataset.relationRemove;
  if (!userId || !relationGroup.value) { if (msg) msg.textContent = '先选群聊'; return; }
  const body = { key: relationGroup.value, userId };
  if (saveBtn) {
    body.affinity = Number(row?.querySelector('[data-relation-affinity]')?.value);
    body.grudge = Number(row?.querySelector('[data-relation-grudge]')?.value);
    if (!Number.isFinite(body.affinity) || !Number.isFinite(body.grudge)) { if (msg) msg.textContent = '数字不合法'; return; }
  } else {
    body.action = 'remove';
    if (!confirm('删除 ' + userId + ' 的关系记录？')) return;
  }
  if (msg) msg.textContent = '保存中…';
  try {
    const data = await api('/api/socialV2/relation', 'POST', body);
    if (!data.ok) throw new Error(data.error || '保存失败');
    await refreshRelationList();
  } catch (error) {
    if (msg) msg.textContent = error.message || '保存失败';
  }
});

emotionReplayRows.addEventListener('click', async event => {
  const button = event.target.closest('[data-emotion-event]');
  if (!button) return;
  const gainInput = document.getElementById('emotionReplayGain');
  if (!gainInput.reportValidity()) return;
  const version = ++emotionReplayRequest;
  const params = new URLSearchParams({ key: emotionReplayGroup.value, eventId: button.dataset.emotionEvent });
  if (gainInput.value !== '') params.set('gain', gainInput.value);
  const trialWindow = document.getElementById('emotionReplayWindow').value;
  if (trialWindow) params.set('window', trialWindow);
  emotionReplayComparison.hidden = false;
  emotionReplayComparison.textContent = '试算中…';
  try {
    const data = await api(emotionReplayRoute + '?' + params);
    if (version !== emotionReplayRequest) return;
    if (!data.ok) throw new Error(data.error || '试算失败');
    emotionReplayComparison.textContent = `当时计分　${emotionResultText(data.recorded)}\n本次试算　${emotionResultText(data.replayed)}`;
  } catch (error) {
    if (version === emotionReplayRequest) emotionReplayComparison.textContent = error.message || '试算失败';
  }
});

export { refreshMoodList, refreshRelationList, relationPanel };

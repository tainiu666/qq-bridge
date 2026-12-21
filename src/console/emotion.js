import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import { editMember } from './emotion-members.js';
import { readEmotionSettings, saveEmotionSettings } from './emotion-settings.js';
import { simulate } from './emotion-sandbox.js';
import { relationBond,ownerLocked } from '../emotion/relations.js';
import { emotionKey, sootheMood } from '../emotion.js';
import { profile, reviseMemory } from './emotion-insights.js';
import { archiveAction, versions } from './emotion-archive.js';
import { groupTraits, spirit } from '../emotion/continuity.js';
import { trendWindow, detectAnomalies } from '../emotion/history.js';

export function registerEmotionRoutes(on, deps) {
  const {
    emotionCfgOf, cfg, emotionGroupKeys, snapshotOf, toneProfile, emotionReplay, canonicalV2Key,
    listRelationLedger, redactSensitiveText, v2SessionAllowed, setMoodState, saveEmotionStore, log,
    appendActivity, persistConfigSettings
  } = deps;

  const endpoint = '/api/socialV2/emotion-v3';
  // 管理操作同步确认落盘；失败时恢复原对象，保留尚未写出的入站变化。
  function transaction(sendJson) {
    if (deps.emotionHealth?.().writable===false) {
      sendJson({ok:false,error:'情绪库只读，请先恢复存档'},503);
      return null;
    }
    const store=deps.emotionStore;
    const before=structuredClone(store), replay=emotionReplay.snapshot?.();
    return ()=>{
      try {
        saveEmotionStore();
        if (deps.flushEmotionStore?.()!==true) throw Error('未落盘');
        return true;
      } catch {
        Object.assign(store,before);
        if (replay) emotionReplay.restore(replay);
        sendJson({ok:false,error:'未能写入情绪库，本次操作已回滚'},503);
        return false;
      }
    };
  }
  let revision=Date.now();
  function allowed(raw) {
    const key = canonicalV2Key(raw);
    return key?.startsWith('group:') && v2SessionAllowed(key) && emotionGroupKeys().includes(key) ? key : null;
  }

  on('GET', endpoint, ({ url, sendJson }) => {
    const groups = emotionGroupKeys();
    const settings = readEmotionSettings(cfg);
    const meta = {version:'3.4',defaults:readEmotionSettings({})};
    const requested = url.searchParams.get('key');
    if (!requested && !groups.length) {
      return sendJson({ok:true,...meta, groups, settings, key:null, members:[], events:[], history:[]});
    }
    const key = requested ? allowed(requested) : groups[0];
    if (!key) return sendJson({ok:false,error:'请选择允许的群聊会话'},400);
    const config = emotionCfgOf(cfg);
    const store = deps.emotionStore;
    const now = Date.now();
    const snapshot = snapshotOf(store,key,config,now);
    const global = spirit(store,config,now);
    const params=url.searchParams;
    const summary=params.get('view')==='summary';
    const requestedId=params.get('member');
    const stamp=[key,revision,Math.floor(now/60000),deps.emotionHealth?.().lastSavedAt,emotionReplay.list(key)[0]?.id,params.get('period'),params.get('range'),requestedId].join('/');
    if (summary && params.get('since')===stamp) return sendJson({ok:true,unchanged:true});
    const rows=listRelationLedger(store,key,config,now);
    const range=params.get('range')||'30d';
    const detail=row=>{
      const info=profile(store,key,{...row,name:redactSensitiveText(row.name),isOwner:row.userId===String(cfg.ownerQQ)},config,now,global,redactSensitiveText);
      if (summary || params.get('view')==='member') info.history=trendWindow(info.history,range,now);
      return info;
    };
    if (params.get('view')==='member') {
      const row=rows.find(r=>r.userId===requestedId);
      return row ? sendJson({ok:true,key,detail:detail(row)}) : sendJson({ok:false,error:'成员不存在'},404);
    }
    const health={...deps.emotionHealth?.(),...emotionReplay.health?.(key),members:rows.length,memories:0};
    const histories=[];
    const members=rows.map(row=>{
      const u=store.users[emotionKey(key,row.userId)];
      health.memories+=(u.episodes?.items?.length||0)+(u.bond?.memories?.length||0);
      histories.push({userId:row.userId,history:u.history});
      if (!summary || row.userId===requestedId) return detail(row);
      const {trust,intimacy,memories}=relationBond(u,now,ownerLocked(cfg,row.userId));
      return {...row,name:redactSensitiveText(row.name),isOwner:row.userId===String(cfg.ownerQQ),brief:true,
        bond:{trust,intimacy,memories:memories.filter(m=>m.type==='conflict' && !m.resolved)
          .map(m=>({...m,summary:redactSensitiveText(m.summary)}))}};
    });
    const allHistory=store.convs[key]?.history||[];
    const history=trendWindow(allHistory,params.get('period')||'30d',now);
    const alerts=detectAnomalies({history:allHistory,members:histories,events:emotionReplay.scoringEvents?.(key)||[],now});
    const saturated=rows.filter(row=>!ownerLocked(cfg,row.userId) && (row.grudge>=50 || Math.abs(row.affinity)>=100));
    if (saturated.length) alerts.push(saturated.length+' 位成员达到好感或记仇上限，可在群友关系查看');
    const full=rows.filter(row=>(store.users[emotionKey(key,row.userId)]?.episodes?.items?.length||0)>=24);
    if (full.length) alerts.push(full.length+' 位成员的经历已满 24 条，添加前请整理记忆');
    if (!health.writable || health.writeFailed) alerts.push('情绪库只读或写入失败，请检查存档');
    if (health.warning) alerts.push(health.warning);
    health.alerts=alerts;
    let backups = [];
    try { backups=versions(deps.STATE_DIR,key); } catch { alerts.push('备份目录不可用'); }
    const correction = emotionReplay.correction(store,key,config);
    const events = emotionReplay.list(key).map(e => ({
      ...e, userId:e.sender?.id, ...e.diagnostics,
      canPreview:!!e.replayable && !!e.seq,
      correctable:correction?.id === e.id,
      contributions:(e.events || []).map(item => ({label:item.label,weight:item.weight}))
    }));
    const tone = toneProfile(snapshot,config,{group:true});
    sendJson({ok:true,key,groups,settings,at:now,label:tone.label,valence:snapshot.valence,
      lastMessageAt:snapshot.lastMessageAt,mode:config.mode,enabled:config.enabled,mood:snapshot.mood,
      ...meta,stamp,health,history,members,events,alerts,backups,global,traits:groupTraits(store.convs[key],config,now)});
  });

  on('POST', endpoint, async ({readBody,sendJson}) => {
    const body = await readBody();
    if (body?.action!=='simulate') revision++;
    if (body?.action === 'settings') {
      const result = saveEmotionSettings(cfg, body.patch, persistConfigSettings);
      if (result.ok) appendActivity('情绪中心更新了全局引擎参数');
      return sendJson(result, result.ok ? 200 : result.status || 400);
    }
    const key = allowed(body?.key);
    if (!key) return sendJson({ok:false,error:'请选择允许的群聊会话'},400);
    const config = emotionCfgOf(cfg);
    const store = deps.emotionStore;
    if (body.action!=='simulate' && body.action!=='export' && deps.emotionHealth?.().writable===false)
      return sendJson({ok:false,error:'情绪库只读，操作已取消'},503);
    if (['backup','restore','export'].includes(body.action)) {
      try {
        const result = archiveAction(deps,key,body);
        appendActivity(key+' 情绪中心'+({backup:'创建备份',restore:'恢复版本',export:'导出数据'})[body.action]);
        return sendJson(result);
      } catch { return sendJson({ok:false,error:'版本不匹配或读写失败，请刷新后检查备份'},409); }
    }
    if (body.action === 'memory') {
      const id = String(body.userId||'');
      if (!/^\d{1,20}$/.test(id)) return sendJson({ok:false,error:'成员无效'},400);
      const commit=transaction(sendJson); if (!commit) return;
      try { reviseMemory(store.users[emotionKey(key,id)],body.patch,Date.now()); }
      catch { return sendJson({ok:false,error:'未保存。请检查记忆锁定、24 条经历上限、过期状态或摘要长度'},400); }
      if (!commit()) return;
      appendActivity(key+' 更新成员记忆');
      return sendJson({ok:true});
    }
    if (body.action==='previewUndo' || body.action==='applyUndo') {
      const id=Number(body.id);
      const scoresOnly=body.scoresOnly===true;
      const startRevision=revision;
      const preview=await emotionReplay.previewAsync(store,key,id,config,scoresOnly);
      if (startRevision!==revision || !allowed(key) || !isDeepStrictEqual(config,emotionCfgOf(cfg)))
        return sendJson({ok:false,error:'重算期间状态或设置已改变，请重新预览'},409);
      if (!preview) return sendJson({ok:false,error:(emotionReplay.health(key).replayFailure||'无法安全重算')+'，已保留原分值'},409);
      const changes=preview.changes;
      const stamp=createHash('sha256').update(JSON.stringify([revision-(body.action==='applyUndo'?1:0),key,id,scoresOnly,emotionReplay.list(key)[0]?.id,changes])).digest('hex');
      if (body.action==='previewUndo') return sendJson({ok:true,changes,stamp});
      if (body.stamp!==stamp) return sendJson({ok:false,error:'状态已改变，请重新预览'},409);
      const commit=transaction(sendJson); if (!commit) return;
      if (!preview.apply())
        return sendJson({ok:false,error:'无法安全重算'},409);
      if (!commit()) return;
      appendActivity(key+' 已撤销判定并重算后续互动');
      return sendJson({ok:true,changes});
    }
    if (body.action === 'undo') {
      const correction = emotionReplay.correction(store,key,config);
      if (!correction || correction.id !== Number(body.id))
        return sendJson({ok:false,error:'状态已变更，请刷新后再试'},409);
      const commit=transaction(sendJson); if (!commit) return;
      correction.apply();
      if (!commit()) return;
      appendActivity(key + ' 已撤销一条情绪判定');
      return sendJson({ok:true});
    }
    const userId = String(body.userId || '');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (body.action !== 'simulate' || !/^\d{1,20}$/.test(userId) || !text || text.length > 2000)
      return sendJson({ok:false,error:'请选择成员并输入 1 至 2000 字的模拟消息'},400);
    try { sendJson(simulate(store,key,config,cfg.ownerQQ,userId,text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean),body,Date.now())); }
    catch { sendJson({ok:false,error:'模拟最多30轮，每轮间隔0至4320分钟，请检查参数'},400); }
  });

  on('GET', '/api/socialV2/moods', ({ sendJson }) => {
    const eCfg = emotionCfgOf(cfg);
    const now = Date.now();
    if (!eCfg.enabled) { sendJson({ ok: true, enabled: false, at: now, groups: [] }); return; }
    const groups = emotionGroupKeys().map((key) => {
      const snapshot = snapshotOf(deps.emotionStore, key, eCfg, now);
      const tone = toneProfile(snapshot, eCfg, { group: true });
      const entries = emotionReplay.list(key);
      const event = entries.find((entry) => entry.kind === 'incoming' && entry.events.length > 0);
      return {
        key, mood: snapshot.mood, valence: snapshot.valence,
        label: tone.label, mode: tone.mode, band: tone.band, lastMessageAt: snapshot.lastMessageAt,
        replayAvailable: entries.length > 0,
        recent: event ? {
          at: event.at, labels: event.events.map((item) => item.label),
          delta: Number((event.after.valence - event.before.valence).toFixed(2))
        } : null
      };
    });
    groups.sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.key.localeCompare(b.key));
    sendJson({ ok: true, enabled: true, at: now, groups });
  });

  on('GET', '/api/socialV2/relations', ({ url, sendJson }) => {
    const rawKey = url.searchParams.get('key');
    const groups = emotionGroupKeys().sort((a, b) =>
      (deps.emotionStore.convs[b]?.lastMessageAt ?? 0) - (deps.emotionStore.convs[a]?.lastMessageAt ?? 0) || a.localeCompare(b));
    const key = rawKey ? canonicalV2Key(rawKey) : groups[0];
    if (rawKey && !groups.includes(key)) {
      sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return;
    }
    const eCfg = emotionCfgOf(cfg);
    const at = Date.now();
    const members = key ? listRelationLedger(deps.emotionStore, key, eCfg, at).map((row) => ({
      ...row, name: redactSensitiveText(row.name), isOwner: row.userId === String(cfg.ownerQQ ?? '')
    })) : [];
    sendJson({ ok: true, at, groups, key: key ?? null, enabled: eCfg.enabled,
      dailyGainCap: eCfg.dailyGainCap, strongThreshold: eCfg.grudge.strongThreshold, members });
  });

  on('POST', '/api/socialV2/mood', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = canonicalV2Key(body?.key);
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) { sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return; }
    const eCfg = emotionCfgOf(cfg);
    const patch = body?.mood && typeof body.mood === 'object' ? body.mood : {};
    const reset = body?.reset === true;
    const commit=transaction(sendJson); if (!commit) return;
    const result = setMoodState(deps.emotionStore, key, patch, { cfg: eCfg, nowMs: Date.now(), reset });
    if (!commit()) return;
    log(`[情绪] 控制台手动设定 ${key}：${reset ? '回到基准心情' : (result.changedKeys?.join('、') || '无变化')}`);
    appendActivity(`${key} 控制台手动设定心情`);
    sendJson({
      ok: true, key, reset, changedKeys: result.changedKeys ?? [],
      before: { mood: result.before.mood, valence: result.before.valence, label: result.before.label },
      after: { mood: result.after.mood, valence: result.after.valence, label: result.after.label }
    });
  });

  on('POST', '/api/socialV2/relation', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = canonicalV2Key(body?.key);
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) { sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return; }
    const userId = String(body?.userId ?? '').trim();
    if (!/^\d{1,20}$/.test(userId) || !emotionGroupKeys().includes(key))
      return sendJson({ok:false,error:'请选择本群成员'},400);
    if (ownerLocked(cfg,userId)) return sendJson({ok:false,error:'主人关系已锁定'},409);
    const {action = 'edit', affinity, grudge, bond, confirmRemove} = body;
    const patch = {action};
    for (const [k,v] of Object.entries({affinity,grudge,bond,confirmRemove})) if (v !== undefined) patch[k] = v;
    const commit=transaction(sendJson); if (!commit) return;
    if (action==='soothe') {
      const store=deps.emotionStore, member=store.users[emotionKey(key,userId)];
      if (!member || !store.convs[key]) return sendJson({ok:false,error:'成员记录不存在，请刷新'},404);
      const config=emotionCfgOf(cfg);
      if (!config.v31 || !config.v32) return sendJson({ok:false,error:'定向安抚需要启用 V3.2'},409);
      sootheMood(store,key,{cfg:config,userId});
      if (!commit()) return;
      revision++;
      appendActivity(key+' 控制台定向安抚');
      return sendJson({ok:true,key,userId,action});
    }
    const result = editMember(deps.emotionStore, emotionKey(key,userId), userId, patch, emotionCfgOf(cfg), Date.now());
    if (!result.ok) return sendJson({ok:false,error:result.status === 409 ? '当前状态无需更改' :
      result.status === 404 ? '成员记录不存在，请刷新' : '请检查操作及输入范围'},result.status || 400);
    if (action==='remove') emotionReplay.clear(key);
    if (!commit()) return;
    appendActivity(key + ' 情绪中心更新群友关系 ' + userId + ' ' + action);
    const scores = item => item ? {affinity:item.affinity,grudge:item.score} : null;
    sendJson({ok:true,key,userId,removed:action==='remove',before:scores(result.before),after:scores(result.after)});
  });

  on('GET', '/api/socialV2/emotion-replay', ({ url, sendJson }) => {
    const rawKey = url.searchParams.get('key');
    const key = canonicalV2Key(rawKey);
    const keys = emotionReplay.keys().filter((entry) => v2SessionAllowed(entry));
    if (!rawKey) { sendJson({ ok: true, keys }); return; }
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) {
      sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return;
    }
    const rawId = url.searchParams.get('eventId');
    if (rawId === null) { sendJson({ ok: true, keys, entries: emotionReplay.list(key) }); return; }
    const rawGain = url.searchParams.get('gain');
    const gain = rawGain === null ? null : Number(rawGain);
    if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))
        || (gain !== null && (!rawGain.trim() || !Number.isFinite(gain) || gain < 0.2 || gain > 3))) {
      sendJson({ ok: false, error: '回放记录或情绪灵敏度不合法' }, 400); return;
    }
    const replayCfg = emotionCfgOf(cfg);
    if (gain !== null) replayCfg.gain = gain;
    const comparison = emotionReplay.replay(key, Number(rawId), replayCfg, { legacyWindow: url.searchParams.get('window') === 'recent-eight' });
    sendJson(comparison ? { ok: true, ...comparison } : { ok: false, error: '该记录已过期或没有回放快照' }, comparison ? 200 : 404);
  });
}

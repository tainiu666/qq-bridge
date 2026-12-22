import { isDeepStrictEqual } from 'node:util';
import { openLedger } from './emotion/ledger.js';
import { undoDiff, correctedScores } from './emotion/undo-diff.js';
import { Worker } from 'node:worker_threads';
import { normalizeEmotionStore, noteSelfSpoke, emotionKey, getRelation, observe, expressionFor, toneProfile } from './emotion.js';

const MAX_ENTRIES = 160;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 96 * 1024;

function senderView(input) {
  const rawId = String(input?.userId ?? '').trim();
  const rawName = String(input?.name ?? '').replace(/\s+/g, ' ').trim();
  const id = /^\d{1,20}$/.test(rawId) ? rawId : '';
  const name = rawName.length > 32 ? rawName.slice(0, 32) + '…' : rawName;
  return id || name ? { id, name } : null;
}

function moodView(snapshot, cfg) {
  const tone = toneProfile(snapshot, cfg, { group: true });
  return { mood: snapshot.mood, label: tone.label, mode: tone.mode, band: tone.band, valence: snapshot.valence };
}

function observationView(result, cfg, beforeRelation, store, input) {
  if (store && result.trace && cfg.v31 && cfg.v32) {
    const plan=expressionFor(store,input.convKey,cfg,input.userId,input.atMs,input.isOwner);
    if (plan) {
      const {prompt,snapshot,...safe}=plan;
      result.trace.plan=safe;
    }
  }
  return {
    diagnostics: result.diagnostics, trace:result.trace,
    before: moodView(result.snapshotBefore, cfg),
    after: moodView(result.snapshotAfter, cfg),
    events: result.events.map(({ id, label, w, fatigue, relFactor }) => ({ id, label, weight: w, fatigue, relFactor })),
    affinityChange: Math.round(((result.relation?.affinity ?? beforeRelation.affinity) - beforeRelation.affinity) * 100) / 100,
    grudgeChange: Math.round(((result.relation?.grudge ?? beforeRelation.grudge) - beforeRelation.grudge) * 100) / 100
  };
}

export function createEmotionReplay(root,warning=()=>{}) {
  const disk=root && openLedger(root);
  let warningText='', timer;
  const oldest=()=>Date.now()-21600000;
  const entries = [];
  let bytes = 0;
  let id = Date.now() * 1000;

  function prune() {
    if (!disk) return;
    for (let i=entries.length-1;i>=0;i--) if (entries[i].view.at<oldest()) bytes-=entries.splice(i,1)[0].size;
  }
  function restore(rows) {
    entries.length=0; bytes=0;
    for (const row of rows) {
      row.size=Buffer.byteLength(JSON.stringify(row.checkpoint));
      entries.push(row);
      bytes+=row.size;
      id=Math.max(id,row.view.id);
      while(entries.length>MAX_ENTRIES || bytes>MAX_BYTES) bytes-=entries.shift().size;
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (disk && entries.length) {
      timer=setTimeout(()=>{timer=null;prune();persist(true);},Math.max(1000,Math.min(...entries.map(e=>e.view.at))-oldest()+100));
      timer.unref();
    }
  }
  let worker, pending=false;
  function failed() {
    warningText='回放暂未持久化，跨重启撤回受限';
    warning(warningText);
  }
  function persist(asyncWrite=false) {
    if (!disk) return;
    prune();
    schedule();
    if (worker && asyncWrite) {pending=true;return;}
    if (worker) {worker.terminate();worker=null;}
    pending=false;
    try {
      if (!asyncWrite || bytes<128*1024) {
        disk.save(entries,Date.now());
        warningText='';
        return;
      }
      const task=new Worker(new URL('./emotion/journal-worker.js',import.meta.url),{
        execArgv:[],workerData:entries
      });
      worker=task;
      task.unref();
      const finish=encoded=>{
        if (worker!==task) return;
        worker=null;
        if (pending) return persist(true);
        if (!encoded) return failed();
        try { disk.save(entries,Date.now(),encoded); warningText=''; } catch {failed();}
      };
      task.once('message',finish);
      task.once('error',()=>finish(null));
      task.once('exit',()=>finish(null));
    } catch { failed(); }
  }
  if (disk) {
    try { restore(disk.load(Date.now())); if (!entries.length) disk.save([],Date.now()); schedule(); }
    catch { warningText='旧回放与当前存档不匹配，已隔离'; }
  }
  const canonical=s=>structuredClone(normalizeEmotionStore(s));
  function add(key, data, checkpoint = null, messageId = '') {
    const size = Buffer.byteLength(JSON.stringify(checkpoint));
    entries.push({ key, view: { id: ++id, ...data }, checkpoint, size, messageId });
    bytes += size;
    while (entries.length > MAX_ENTRIES || bytes > MAX_BYTES) bytes -= entries.shift().size;
  }

  // 仅当重新计算和现状完全一致才可回退。保留其后的出站时间戳。
  function correction(store, key, cfg) {
    const entry = entries.findLast(e => e.key === key && e.view.kind === 'incoming');
    if (!entry?.checkpoint || !cfg.enabled) return null;
    const { state, input } = entry.checkpoint;
    const person = emotionKey(key, input.userId);
    const participants=new Set([person,...Object.keys(state.users)]);
    const expected = structuredClone(state);
    observe(expected, {...input, cfg});
    const actual = store.convs[key];
    if (!actual || !expected.convs[key]) return null;
    const outgoing = actual.lastSelfAt > expected.convs[key].lastSelfAt;
    if (outgoing) Object.assign(expected.convs[key], { lastSelfAt: actual.lastSelfAt, lastMessageAt: actual.lastSelfAt });
    // 快照经 structuredClone 后，疲劳表的 null 原型会变为普通对象，比较前统一表示。
    if (!isDeepStrictEqual(canonical(expected),canonical({convs:{[key]:actual},users:Object.fromEntries([...participants].map(p=>[p,store.users[p]]))}))) return null;
    return { id: entry.view.id, apply() {
      const conv = state.convs[key];
      if (conv) {
        const restored = structuredClone(conv);
        if (restored.fatigue) for (const k of ['ev','tx']) Object.setPrototypeOf(restored.fatigue[k], null);
        store.convs[key] = restored;
      }
      else delete store.convs[key];
      if (outgoing) noteSelfSpoke(store, key, actual.lastSelfAt);
      for (const p of participants) {
        if (state.users[p]) store.users[p]=structuredClone(state.users[p]);
        else delete store.users[p];
      }
      bytes -= entry.size;
      entries.splice(entries.indexOf(entry), 1);
    }};
  }

  // 双轨重放。同一群后续每个检查点都要相符，才一起替换账本与可回放快照。
  function prepareRetraction(store, key, messageId, cfg) {
    const start = entries.findIndex(e => e.key === key && e.messageId === messageId);
    if (start < 0 || !messageId || !cfg.enabled) return null;
    const rows = entries.slice(start).filter(e => e.key === key && e.view.kind === 'incoming');
    if (!rows.length || rows.some(e => !e.checkpoint)) return null;
    const expected = structuredClone(rows[0].checkpoint.state);
    const revised = structuredClone(expected);
    const touched = new Set(), updates = [];
    const same = (a,b) => isDeepStrictEqual(structuredClone(a),structuredClone(b));
    const sameUser=(a,b,p)=>same(a,b) || same(canonical({users:{[p]:a}}),canonical({users:{[p]:b}}));
    function sync(conv) {
      if (conv?.lastSelfAt > (expected.convs[key]?.lastSelfAt || 0)) {
        for (const s of [expected,revised]) noteSelfSpoke(s,key,conv.lastSelfAt);
      }
      return same(expected.convs[key],conv) || same(canonical(expected).convs,canonical({convs:{[key]:conv}}).convs);
    }
    for (const row of rows) {
      const {state,input} = row.checkpoint;
      const person = emotionKey(key,input.userId);
      if (!sync(state.convs[key])) return null;
      for (const p of new Set([person,...Object.keys(state.users)])) {
        if (!touched.has(p) && state.users[p]) {
          for (const s of [expected,revised]) s.users[p] = structuredClone(state.users[p]);
        }
        touched.add(p);
        if (!sameUser(expected.users[p],state.users[p],p)) return null;
      }
      observe(expected,{...input,cfg});
      if (row === rows[0]) continue;
      const cap = this.capture(revised,cfg,input,row.view.seq,row.messageId);
      const result = observe(revised,{...input,cfg});
      if (!cap?.checkpoint || !result.mutated) return null;
      updates.push({row,checkpoint:cap.checkpoint,view:observationView(result,cfg,cap.relation,revised,input)});
    }
    if (!sync(store.convs[key]) || [...touched].some(p=>!sameUser(expected.users[p],store.users[p],p))) return null;
    return {revised,touched,apply:()=>{
      if (revised.convs[key]) store.convs[key] = revised.convs[key];
      else delete store.convs[key];
      for (const p of touched) {
        if (revised.users[p]) store.users[p] = revised.users[p];
        else delete store.users[p];
      }
      for (const {row,checkpoint,view} of updates) {
        bytes -= row.size;
        row.checkpoint = checkpoint;
        row.size = Buffer.byteLength(JSON.stringify(checkpoint));
        bytes += row.size;
        Object.assign(row.view,view);
      }
      this.forget(key,messageId);
      while (bytes > MAX_BYTES) bytes -= entries.shift().size;
      return true;
    }};
  }

  const timings=[];
  let busy=false,failedCount=0,lastFailure='';
  const groupState=(store,key)=>structuredClone({
    convs:store.convs[key]?{[key]:store.convs[key]}:{},
    users:Object.fromEntries(Object.entries(store.users).filter(([,u])=>u.convKey===key))
  });
  const groupRows=key=>entries.filter(e=>e.key===key);
  const discard=reason=>{ failedCount++; lastFailure=reason; return null; };
  // 长回放只在独立线程上计算。原群状态、行身份与检查点均未变化才接受结果。
  async function background(store,key,id,cfg,scoresOnly) {
    if (busy) return discard('正在重算，请稍后再试');
    const start=performance.now();
    busy=true;
    try {
      const rows=groupRows(key),saved=groupState(store,key);
      const refs=rows.map(r=>r.checkpoint);
      const valid=()=>{
        const current=groupRows(key);
        return current.length===rows.length && current.every((r,i)=>r===rows[i] && r.checkpoint===refs[i]) &&
          isDeepStrictEqual(saved,groupState(store,key));
      };
      const result=await new Promise((resolve,reject)=>{
        const task=new Worker(new URL('./emotion/retraction-worker.js',import.meta.url),{
          execArgv:[],workerData:{store:saved,key,rows,id,cfg,scoresOnly}
        });
        const timeout=setTimeout(()=>{task.terminate();reject(Error('超时'));},12000);
        task.once('message',resolve);
        task.once('error',reject);
        task.once('exit',()=>{clearTimeout(timeout);resolve(null);});
      });
      if (!result) return discard(scoresOnly?'无可纠正分值或快照不一致':'检查点不完整或计分规则已变化');
      if (!valid()) return discard('重算期间状态已变化');
      return {changes:result.changes,apply:()=>{
        if (!valid()) return false;
        for (const p of Object.keys(saved.users)) delete store.users[p];
        Object.assign(store.users,result.store.users);
        if (result.store.convs[key]) store.convs[key]=result.store.convs[key];
        else delete store.convs[key];
        const replacements=new Map(result.rows.map(e=>[e.view.id,e]));
        for (let i=entries.length-1;i>=0;i--) {
          if (entries[i].key!==key) continue;
          const row=replacements.get(entries[i].view.id);
          bytes-=entries[i].size;
          if (row) { entries[i]=row; bytes+=row.size; }
          else entries.splice(i,1);
        }
        while (bytes>MAX_BYTES) bytes-=entries.shift().size;
        return true;
      }};
    } catch { return discard('后台重算失败或超时'); }
    finally {
      busy=false;
      timings.push(Math.round(performance.now()-start));
      if (timings.length>100) timings.shift();
    }
  }
  function timedPrepare(...args) {
    const start=performance.now();
    try { return prepareRetraction.apply(this,args); }
    finally {
      timings.push(Math.round(performance.now()-start));
      if (timings.length>100) timings.shift();
    }
  }
  return {
    persist, snapshot:()=>entries.map(e=>({...e,view:{...e.view}})),restore,
    health(key) {
      prune();
      const rows=entries.filter(e=>e.key===key && e.view.kind==='incoming');
      const sorted=timings.slice().sort((a,b)=>a-b);
      return {replayBusy:busy,replayFailures:failedCount,replayFailure:lastFailure,replaySamples:sorted.length,replayP95Ms:sorted[Math.ceil(sorted.length*.95)-1]??null,entries:rows.length,replayable:rows.filter(e=>e.checkpoint).length,oldestAt:rows[0]?.view.at||0,warning:warningText};
    },
    correction,
    // 仅在同一同步请求内应用预演结果，跨请求须重新校验并计算。
    longReplay(key,messageId) {
      const rows=groupRows(key);
      const i=rows.findIndex(e=>e.messageId===messageId);
      return i>=0 && rows.length-i>=24 ? rows[i].view.id : null;
    },
    async previewAsync(store,key,id,cfg,scoresOnly=false) {
      const row=entries.find(e=>e.key===key && e.view.id===id);
      if (!row?.messageId || !row.checkpoint) return discard('回放已过期或缺少快照');
      if (this.longReplay(key,row.messageId)) return background(store,key,id,cfg,scoresOnly);
      return this.previewUndo(store,key,id,cfg,scoresOnly) || discard(scoresOnly?'无可纠正分值或快照不一致':'状态或参数已改变');
    },
    previewUndo(store,key,id,cfg,scoresOnly=false) {
      const row=entries.find(e=>e.key===key && e.view.id===id);
      if (!row?.messageId || !row.checkpoint) return null;
      const plan=timedPrepare.call(this,store,key,row.messageId,cfg);
      if (!plan) return null;
      const copy=plan.revised,changes=[];
      for (const p of plan.touched) {
        const a=store.users[p];
        if (scoresOnly) copy.users[p]=correctedScores(a,copy.users[p],cfg);
        const change=undoDiff(a,copy.users[p]);
        if (change) changes.push(change);
      }
      if (!scoresOnly) return {changes,messageId:row.messageId,apply:plan.apply};
      if (!changes.length) return null;
      return {changes,messageId:row.messageId,apply:()=>{
        for (const p of plan.touched) if (copy.users[p]) store.users[p]=copy.users[p];
        this.invalidate(key,row.messageId);
        return true;
      }};
    },
    clear(key) {
      for (let i = entries.length - 1; i >= 0; i--) if (entries[i].key === key) bytes -= entries.splice(i, 1)[0].size;
    },
    retract(store,key,messageId,cfg) {
      return timedPrepare.call(this,store,key,messageId,cfg)?.apply() ?? false;
    },
    capture(store, cfg, input, seq, messageId) {
      if (!input.convKey.startsWith('group:') || !Number.isSafeInteger(seq)) return null;
      const relation = getRelation(store, input.convKey, input.userId, cfg, input.atMs);
      const person = emotionKey(input.convKey, input.userId);
      const conv = store.convs[input.convKey];
      const user = store.users[person];
      const state = { convs: conv ? { [input.convKey]: conv } : {}, users: user ? { [person]: user } : {} };
      if (input.intervention) state.users=Object.fromEntries(Object.entries(store.users).filter(([,u])=>u.convKey===input.convKey));
      const replayable = String(input.text ?? '').length <= 2000
        && Buffer.byteLength(JSON.stringify(state)) <= (input.intervention ? 2*1024*1024 : MAX_CHECKPOINT_BYTES);
      const checkpoint = replayable ? { state: structuredClone(state), input: structuredClone({ ...input, cfg: undefined }) } : null;
      return { seq, relation, checkpoint, messageId: String(messageId ?? '') };
    },
    record(input, cfg, capture, result, store) {
      if (!capture || !result.mutated) return;
      add(input.convKey, {
        kind: 'incoming', seq: capture.seq, at: input.atMs, owner: input.isOwner === true,
        addressed: input.addressedToSelf === true ? 'self' : input.addressedToOther === true ? 'other' : 'implicit',
        sender: senderView(input),
        replayable: capture.checkpoint !== null,
        ...observationView(result, cfg, capture.relation,store,input)
      }, capture.checkpoint, capture.messageId);
    },
    reply(key, audience, channel, bias = null, meta = {}) {
      if (!key.startsWith('group:')) return;
      const match=entries.findLast(e=>e.key===key && e.view.kind==='incoming' &&
        e.view.sender?.id===String(audience?.userId) && (audience?.seq==null ? Date.now()-e.view.at<=180000 : e.view.seq===audience.seq));
      add(key, {
        plan:match?.view.trace?.plan,
        actual:{channel,length:meta.length,profile:bias?.appliedProfile || null,stickerMood:meta.stickerMood,confirmed:true},
        kind: 'reply', at: Date.now(), channel, seq: audience?.seq ?? null,
        audience: audience?.isOwner ? 'owner' : audience?.userId ? 'guest' : 'unknown',
        sender: senderView({ userId: audience?.userId }),
        source: audience?.source ?? 'unknown',
        ...(bias ? { voice: { mode: bias.mode, band: bias.band, label: bias.label } } : {})
      });
    },
    keys() {
      return [...new Set(entries.map((entry) => entry.key))];
    },
    // 无法安全重算时，丢弃同群可能带有原文的后续检查点，保留无原文的诊断信息。
    invalidate(key,messageId) {
      const index=entries.findIndex(e=>e.key===key && e.messageId===messageId);
      const referenced=u=>u?.strikes?.some(s=>s.messageId===messageId)
        || u?.bond?.memories?.some(m=>m.messageId===messageId)
        || u?.episodes?.items?.some(m=>m.messageId===messageId)
        || u?.concern?.messageId===messageId
        || (Array.isArray(u?.episodes?.noFollowBy) && u.episodes.noFollowBy.includes(messageId))
        || Object.values(u?.episodes?.mutedBy||{}).some(by=>Array.isArray(by) && by.includes(messageId))
        || Object.values(u?.episodes?.blockedBy||{}).some(rec=>Array.isArray(rec?.by) && rec.by.includes(messageId));
      let changed=index>=0;
      for (const e of entries.slice(Math.max(0,index))) {
        if (e.key!==key || !e.checkpoint) continue;
        if (index<0 && !Object.values(e.checkpoint.state.users).some(referenced)) continue;
        bytes-=e.size;
        e.size=4; bytes+=4;
        e.checkpoint=null;
        e.view={...e.view,replayable:false,invalidated:true};
        changed=true;
      }
      this.forget(key,messageId);
      return changed;

    },
    forget(key, messageId) {
      const index = entries.findIndex((entry) => entry.key === key && entry.messageId === messageId);
      if (index >= 0) bytes -= entries.splice(index, 1)[0].size;
    },
    scoringEvents(key) {
      return entries.filter(e=>e.key===key && e.view.kind==='incoming')
        .map(e=>({at:e.view.at,messageId:e.messageId,affinityChange:e.view.affinityChange}));
    },
    list(key) {
      return entries.filter((entry) => entry.key === key).slice(-50).reverse().map((entry) => entry.view);
    },
    replay(key, eventId, cfg, { legacyWindow = false } = {}) {
      const found = entries.find((entry) => entry.key === key && entry.view.id === eventId);
      const checkpoint = found?.checkpoint;
      if (!checkpoint) return null;
      const { input } = checkpoint;
      const state = structuredClone(checkpoint.state);
      // 让 observe 通过旧存档的迁移路径，只从最近八条恢复计分窗口。
      if (legacyWindow && state.convs[key]) delete state.convs[key].fatigue;
      const before = getRelation(state, key, input.userId, cfg, input.atMs);
      const result = observe(state, { ...input, cfg });
      return result.mutated ? { recorded: found.view, replayed: observationView(result, cfg, before) } : null;
    }
  };
}

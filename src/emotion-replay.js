import { emotionKey, getRelation, observe, toneProfile } from './emotion.js';

const MAX_ENTRIES = 160;
const MAX_BYTES = 2 * 1024 * 1024;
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
  return { label: tone.label, mode: tone.mode, band: tone.band, valence: snapshot.valence };
}

function observationView(result, cfg, beforeRelation) {
  return {
    before: moodView(result.snapshotBefore, cfg),
    after: moodView(result.snapshotAfter, cfg),
    events: result.events.map(({ id, label, w, fatigue, relFactor }) => ({ id, label, weight: w, fatigue, relFactor })),
    affinityChange: Math.round(((result.relation?.affinity ?? beforeRelation.affinity) - beforeRelation.affinity) * 100) / 100,
    grudgeChange: Math.round(((result.relation?.grudge ?? beforeRelation.grudge) - beforeRelation.grudge) * 100) / 100
  };
}

export function createEmotionReplay() {
  const entries = [];
  let bytes = 0;
  let id = 0;

  function add(key, data, checkpoint = null, messageId = '') {
    const size = Buffer.byteLength(JSON.stringify(checkpoint));
    entries.push({ key, view: { id: ++id, ...data }, checkpoint, size, messageId });
    bytes += size;
    while (entries.length > MAX_ENTRIES || bytes > MAX_BYTES) bytes -= entries.shift().size;
  }

  return {
    capture(store, cfg, input, seq, messageId) {
      if (!input.convKey.startsWith('group:') || !Number.isSafeInteger(seq)) return null;
      const relation = getRelation(store, input.convKey, input.userId, cfg, input.atMs);
      const person = emotionKey(input.convKey, input.userId);
      const conv = store.convs[input.convKey];
      const user = store.users[person];
      const state = { convs: conv ? { [input.convKey]: conv } : {}, users: user ? { [person]: user } : {} };
      const replayable = String(input.text ?? '').length <= 2000
        && Buffer.byteLength(JSON.stringify(state)) <= MAX_CHECKPOINT_BYTES;
      const checkpoint = replayable ? { state: structuredClone(state), input: { ...input, cfg: undefined } } : null;
      return { seq, relation, checkpoint, messageId: String(messageId ?? '') };
    },
    record(input, cfg, capture, result) {
      if (!capture || !result.mutated) return;
      add(input.convKey, {
        kind: 'incoming', seq: capture.seq, at: input.atMs, owner: input.isOwner === true,
        addressed: input.addressedToSelf === true ? 'self' : input.addressedToOther === true ? 'other' : 'implicit',
        sender: senderView(input),
        replayable: capture.checkpoint !== null,
        ...observationView(result, cfg, capture.relation)
      }, capture.checkpoint, capture.messageId);
    },
    reply(key, audience, channel, bias = null) {
      if (!key.startsWith('group:')) return;
      add(key, {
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
    forget(key, messageId) {
      const index = entries.findIndex((entry) => entry.key === key && entry.messageId === messageId);
      if (index >= 0) bytes -= entries.splice(index, 1)[0].size;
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

import { restoreReplyTasks } from './context-replies.js';
import { normalizeReplyTasks } from './context-ledger.js';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

// The JSON checkpoint remains authoritative during migration. Each mirror
// generation commits atomically. Failed writes rebuild from the next checkpoint.
export function openGroupMirror(file) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS conversations(k TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL);
    `);
  } catch (error) { db.close(); throw error; }
  const put = db.prepare('INSERT OR REPLACE INTO conversations VALUES (?, ?)');
  const drop = db.prepare('DELETE FROM conversations WHERE k=?');
  return {
    commit(changes, removed, paused, reset = false) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (reset) db.exec('DELETE FROM conversations');
        for (const key of removed) drop.run(key);
        for (const [key, row] of changes) put.run(key, row.text);
        db.prepare('INSERT OR REPLACE INTO checkpoint VALUES(1, ?)').run(Number(paused));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    snapshot() {
      db.exec('BEGIN');
      try {
        const paused = !!db.prepare('SELECT paused FROM checkpoint').get()?.paused;
        const rows = db.prepare('SELECT k, body FROM conversations').all();
        return { paused, conversations: Object.fromEntries(rows.map(row => [row.k, JSON.parse(row.body)])) };
      } finally { db.exec('ROLLBACK'); }
    },
    close() { db.close(); }
  };
}
import { sanitizeForwardId } from './forward.js';
import { unreadMessagesV2 } from './group-history.js';
import { sendHistoryLimit } from './group-send-policy.js';
import { emptyMemoryBucket, normalizeMemoryState as normalizeMemoryStateV2, memoryBucketSnapshot } from './group-memory.js';
import * as groupWakePolicy from './group-wake.js';

const { normalizeSpeakerIds: normalizeSpeakerIdsV2, pickWakeTriggers: pickWakeTriggersV2 } = groupWakePolicy;

// 定向/普通两个唤醒时间桶都只服务 1 分钟与 1 小时限频窗口，
// 超过 1 小时、非法或未来的时间戳不会再参与判定，在加载与落盘时分别清洗。
// 【不变式】两桶必须各自清洗、各自持久化，互不截断、互不清空。
const WAKE_BUCKET_LIMIT = 200;
const WAKE_BUCKET_TTL_MS = 60 * 60 * 1000;

// 重启唤醒检查点：只恢复约定的白名单字段，不重新创建计时器。
const RESTART_WAKE_REASONS = new Set([
  'anyMessage', 'atMention', 'nameMention', 'followup', 'private', 'poke', 'videoClip',
  'question', 'probability', 'keyword', 'speaker', 'bootstrap',
]);

export function normalizeRestartWakesV2(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const { reason, seq, owner, due } = raw;
    if (!RESTART_WAKE_REASONS.has(reason)) continue;
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    if (typeof owner !== 'boolean') continue;
    if (!Number.isFinite(due) || due <= 0) continue;
    out.push({ reason, seq, owner, due });
    if (out.length >= 20) break;
  }
  return out;
}

export function clampMaxDeliveredSeqV2(value, lastUnreadSeq) {
  const limit = Number.isSafeInteger(lastUnreadSeq) && lastUnreadSeq > 0 ? lastUnreadSeq : 0;
  if (!Number.isSafeInteger(value) || value <= 0) return 0;
  return Math.min(value, limit);
}

export function normalizeWakeTimesV2(value, now = Date.now()) {
  if (!Array.isArray(value)) return [];
  const out = [];
  let ordered = true;
  let previous = -Infinity;
  for (const raw of value) {
    const t = Number(raw);
    if (!Number.isFinite(t) || t <= 0 || t > now || now - t >= WAKE_BUCKET_TTL_MS) continue;
    if (t < previous) ordered = false;
    previous = t;
    out.push(t);
  }
  if (!ordered) out.sort((a, b) => a - b);
  return out.length > WAKE_BUCKET_LIMIT ? out.slice(-WAKE_BUCKET_LIMIT) : out;
}

// 快照对象只活到紧随其后的同步 JSON.stringify，未超上限时无需复制数组。
export function snapshotTail(value, limit) {
  return value.length > limit ? value.slice(-limit) : value;
}

// 保存时只对内容相等的大字段复用上次序列化文本：逐值比较能发现原地深层修改、删除与顺序变化；
// 缓存随 savedRows 在落盘成功后才提交，失败重试仍按当前值重新生成。
const CACHED_STATE_FIELDS = new Set([
  'recentMessages', 'unread', 'pendingCatchup', 'modelSeenSeqs', 'memory', 'seenForwardIds'
]);

// Keep primitive values and key order detached from the mutable state. Custom
// JSON hooks must always run again, even after replacing a Date with {}.
const uncached = Symbol('uncached');
function snapshotValue(a) {
  if (typeof a?.toJSON === 'function') return uncached;
  if (!a || typeof a !== 'object') return a;
  if (Array.isArray(a)) return a.map(snapshotValue);
  const keys = Object.keys(a);
  return { keys, values: keys.map(k => snapshotValue(a[k])) };
}

function sameJsonValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || typeof a.toJSON === 'function') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJsonValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  let i = 0;
  for (const key in a) {
    if (key !== b.keys[i] || !Object.hasOwn(a, key)) return false;
    const y = b.values[i++];
    if (a[key] !== y && !sameJsonValue(a[key], y)) return false;
  }
  return i === b.keys.length;
}

// 返回整行 JSON 文本与变化字段的缓存；字段顺序与直接 JSON.stringify(row) 一致。
function serializeStateRow(row, cachedFields) {
  const parts = [];
  const updates = {};
  for (const name of Object.keys(row)) {
    const value = row[name];
    if (value === undefined) continue;
    if (CACHED_STATE_FIELDS.has(name)) {
      const cached = cachedFields?.[name];
      if (cached && sameJsonValue(value, cached.value)) {
        parts.push(JSON.stringify(name) + ':' + cached.text);
        continue;
      }
      const text = JSON.stringify(value);
      if (text === undefined) continue;
      parts.push(JSON.stringify(name) + ':' + text);
      updates[name] = { text, value: snapshotValue(value) };
      continue;
    }
    const text = JSON.stringify(value);
    if (text !== undefined) parts.push(JSON.stringify(name) + ':' + text);
  }
  return { text: '{' + parts.join(',') + '}', updates };
}

export function createGroupState({
  cfg, fs, SOCIAL_V2_FILE, atomicWriteTextSynced, rememberAgentToken, log,
  shadow = process.env.QQ_BRIDGE_TEST_LIVE !== '0' && (process.env.QQB_GROUP_SQLITE === undefined
    ? existsSync(new URL('../state/performance/group-shadow.enabled', import.meta.url))
    : process.env.QQB_GROUP_SQLITE === 'shadow'),
  canonicalV2Key, baseKeyOfConv, configWakeConfigForV2, scheduleProactiveCheckV2, setupSleepTimerV2, clearTimeout,
  captureWakeCheckpoint = (st) => st.restartWakes ?? []
}) {
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: cfg.socialV2?.paused === true,
    activityPersisted: true,
  };
  const seenForwardIds = new Map(); // key -> Set<string>
  function defaultWakeConfigV2() {
    return groupWakePolicy.createDefaultWakeConfig(cfg.socialV2?.wake ?? {});
  }

  // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
  // 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
  function refreshDefaultWakeConfigV2(st, resetDeadline = false) {
    return groupWakePolicy.refreshDefaultWakeConfig(st, { makeDefault: defaultWakeConfigV2, resetDeadline });
  }

  // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
  function refreshAllDefaultWakeConfigsV2(resetDeadline) {
    let changed = false;
    for (const [key, state] of socialV2.conversations) {
      const previous = state.wakeConfig;
      if (!refreshDefaultWakeConfigV2(state, resetDeadline)) continue;
      changed = true;
      if (previous.infinite !== state.wakeConfig.infinite || previous.sleepUntil !== state.wakeConfig.sleepUntil) {
        setupSleepTimerV2(key);
      }
    }
    if (changed) saveSocialV2State();
    return changed;
  }


  // 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
  // 判据本身是纯函数（group-wake.js 的 isWakeable），这里只负责重置与落盘。
  // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
    wc.triggers.speakerIds = normalizeSpeakerIdsV2(wc.triggers.speakerIds);
    if (!groupWakePolicy.isWakeable(wc)) {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      st.wakeConfig = defaultWakeConfigV2();
      if (!opts.skipSave) saveSocialV2State();
      if (key) setupSleepTimerV2(key);
      log(`[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠`);
    }
  }

  /**
   * 只读地取会话状态：**不存在就返回 null，绝不创建**。
   *
   * 2026-11-09 修复：getSocialV2State 名义上是「读」，实际在缺失时会建状态、起主动机会与睡眠
   * 两个定时器、并落盘。而 /api/socialV2/active-members、/api/socialV2/memory 这类只读端点
   * 会拿**调用方传进来的任意 key** 去调它 —— 循环请求 ?key=group:123456 就能凭空建出无数
   * 会话状态和定时器（内存 + 定时器 + 磁盘写入三重放大）。只读路径一律走这个。
   */
  function peekSocialV2State(key) {
    const canonical = canonicalV2Key(baseKeyOfConv(key));
    if (!canonical) return null;
    return socialV2.conversations.get(canonical) ?? null;
  }

  function getSocialV2State(key) {
    // 槽位后缀（#guest）只用于 DSH 会话隔离，社交状态必须永远挂在基础 key 上；
    // 否则事件流拿到 session 的槽 key 来查状态时会抛「无效的会话 key」，整条事件流被打断。
    key = baseKeyOfConv(key);
    // 只允许内部约定的会话 key 格式，并统一成无前导零的正整数形式，防止同一会话分裂成多个状态。
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`无效的会话 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        wakeConfig: defaultWakeConfigV2(),
        recentMessages: [],
        unread: [],
        lastWakeReason: '',
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        wakeTimes: [],
        directedWakeTimes: [],
        sendTimes: [],
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        rateLimitRetries: new Map(),
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        maxDeliveredSeq: 0,
        restartWakes: [],
        replyTasks: [],
        modelSeenSeqs: new Set(),
        // 轻量记忆分槽：owner=群里管理员那一路，guest=群友那一路（私聊两槽等价，只写 owner）。
        memory: { owner: emptyMemoryBucket(), guest: emptyMemoryBucket() }
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      scheduleProactiveCheckV2(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  let socialV2Writable = true;
  function loadSocialV2State() {
    try {
      // 记下读取时刻的文件指纹。加载末尾会统一落盘一次（为了让 ensureWakeableV2
      // 中途的改动不丢），但如果这期间**别的进程**已经写过这个文件，我们手上的
      // 内存态就是旧的 —— 再写回去等于把它那份更新的状态覆盖掉。
      // 这不是假想：日志里出现过两个桥接实例同时启动，第二个实例在加载后立刻回写，
      // 把第一个实例刚更新的读水位/唤醒时间/转发 id 全部退回旧值。
      const fileStamp = (() => {
        try {
          const s = fs.statSync(SOCIAL_V2_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(SOCIAL_V2_FILE, 'utf8').replace(/^\uFEFF/, ''));
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
      if (!raw || !raw.conversations || typeof raw.conversations !== 'object' || Array.isArray(raw.conversations)) {
        throw new Error('缺少有效的 conversations 对象');
      }
      for (const val of Object.values(raw.conversations)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)
            || ['recentMessages', 'unread', 'pendingCatchup'].some((k) => val[k] != null && !Array.isArray(val[k]))) {
          throw new Error('存在无法恢复的二代会话记录');
        }
      }
      // 【2026-11-12】暂停开关以 config.json 为准；config 没写才回落到状态文件。
      socialV2.paused = typeof cfg.socialV2?.paused === 'boolean' ? cfg.socialV2.paused : raw?.paused === true;
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [key, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          if (!/^(group|private):\d+$/.test(key)) continue;
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const restoreMessages = (items) => (Array.isArray(items) ? items : []).map((message) => message?.isSelf === true
            ? { ...message, isOwner: false, ownerLabel: '' } : message);
          // 【2026-11-13 修】原先 triggers 写在三个 spread 之后，直接用 state 那份盖掉了
          // config.json 里的设置 —— 这就是「重启后概率/盯人/有限潜水被吃回去」的根因。
          // 现在 config.json 的 triggers 最后合并、优先级最高；state 只在 config 没写时生效。
          const cfgWakeForLoad = configWakeConfigForV2(cfg, key) ?? null;
          const stateWake = val.wakeConfig ?? {};
          const mergedTriggers = pickWakeTriggersV2(
            { ...(stateWake.triggers ?? {}), ...((cfgWakeForLoad && cfgWakeForLoad.triggers) ?? {}) },
            defaultWc.triggers
          );
          if (cfgWakeForLoad) {
            log(`[加载] ${key} 采用 config.json 的唤醒配置（infinite=${cfgWakeForLoad.infinite} sleepUntil=${cfgWakeForLoad.sleepUntil ?? '-'} 概率=${mergedTriggers.probability} 盯人=${mergedTriggers.speakerIds.length}）`);
          }
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...stateWake,
              ...(cfgWakeForLoad ?? {}),
              // 【2026-11-13】用户在 config.json 里显式写过这条会话，就不许它再被
              // refreshDefaultWakeConfigV2（只刷新 confirmedBy==='default' 的会话）整份换回默认值。
              confirmedBy: (cfgWakeForLoad && stateWake.confirmedBy === 'default') ? 'config' : stateWake.confirmedBy,
              // 加载时也按已知字段过滤：旧状态文件里可能残留任意键（见 WAKE_TRIGGER_KEYS）。
              triggers: mergedTriggers
            },
            recentMessages: restoreMessages(val.recentMessages),
            unread: restoreMessages(val.unread),
            pendingCatchup: restoreMessages(val.pendingCatchup)
              .filter((m) => Number.isSafeInteger(m?.seq) && m.seq > 0).slice(-200),
            catchupNeeded: val.catchupNeeded === true,
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            needsSessionBootstrap: val.needsSessionBootstrap === true,
            wakeTimes: normalizeWakeTimesV2(val.wakeTimes),
            directedWakeTimes: normalizeWakeTimesV2(val.directedWakeTimes),
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            pendingWakeTimer: null,
            sleepTimer: null,
            replyCheckTimer: null,
            proactiveTimer: null,
            lastIncomingAt: Number(val.lastIncomingAt) || 0,
            preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
            preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
            preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
            maxDeliveredSeq: clampMaxDeliveredSeqV2(val.maxDeliveredSeq, Number(val.lastUnreadSeq) || 0),
            restartWakes: normalizeRestartWakesV2(val.restartWakes),
            replyTasks: restoreReplyTasks(val.replyTasks),
            // 与 saveSocialV2State 对应：把落盘的「已展示」序号还原成 Set，
            // 否则重启后每轮补看都会从头再补一遍同一批消息。
            modelSeenSeqs: new Set((Array.isArray(val.modelSeenSeqs) ? val.modelSeenSeqs : [])
              .filter((n) => Number.isSafeInteger(n) && n > 0)),
            catchupLastAckSeq: Number(val.catchupLastAckSeq) || 0,
            catchupStallCount: Math.min(4, Math.max(0, Number(val.catchupStallCount) || 0)),
            memory: normalizeMemoryStateV2(val)
          };
          // 旧状态/异常状态里的指定成员名单也统一归一化，防止“null”/非法值污染。
          if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
            st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
            if (key.startsWith('private:')) st.wakeConfig.triggers.speakerIds = [];
          }
          // 仍使用默认唤醒配置的会话，在重启加载时同步到当前推荐/默认参数。
          refreshDefaultWakeConfigV2(st);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          // 重启后从已持久化的消息与 seenForwardIds 字段重建“本会话见过的 forward id”
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...st.recentMessages, ...unreadMessagesV2(st)]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          ensureWakeableV2(st, { skipSave: true, key });
          scheduleProactiveCheckV2(key);
        }
        // 加载阶段统一落盘一次，避免 ensureWakeableV2 中途写盘覆盖未加载会话。
        // 但只有在文件仍是「我们读到的那一份」时才写：否则说明有另一个进程写过它，
        // 我们手里的内存态已经过时，回写会静默吞掉对方的新数据。
        const nowStamp = (() => {
          try {
            const s = fs.statSync(SOCIAL_V2_FILE);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          throw new Error('加载时被其它进程改写');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      socialV2Writable = false;
      log('⚠️ state/social-v2.json 无法可靠读取，已停止写回；请备份并修复后重启:', error?.message ?? error);
    }
  }

  let savedRows = new Map();
  let savedPaused;
  let mirror, rebuild = true;
  function mirrorChanges(changes, removed) {
    if (!shadow) return;
    try {
      mirror ??= openGroupMirror(SOCIAL_V2_FILE + '.shadow.sqlite');
      mirror.commit(rebuild ? savedRows : changes, removed, socialV2.paused, rebuild);
      rebuild = false;
    } catch (error) {
      rebuild = true;
      log('群状态 SQLite 副本写入失败，保留 JSON，下一次写入重建', error.code);
    }
  }

  function saveSocialV2State() {
    if (!socialV2Writable) return false;
    try {
      const changes = new Map();
      const removed = [];
      const now = Date.now();
      let dirty = savedPaused !== socialV2.paused || savedRows.size !== socialV2.conversations.size;
      const sendLimit = sendHistoryLimit(cfg.socialV2?.send);
      for (const [key, st] of socialV2.conversations) {
        const row = {
          wakeConfig: st.wakeConfig,
          recentMessages: snapshotTail(st.recentMessages, 200),
          unread: st.unread,
          pendingCatchup: st.pendingCatchup || [],
          catchupNeeded: st.catchupNeeded === true,
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          ...(st.needsSessionBootstrap ? { needsSessionBootstrap: true } : {}),
          wakeTimes: normalizeWakeTimesV2(st.wakeTimes, now),
          directedWakeTimes: normalizeWakeTimesV2(st.directedWakeTimes, now),
          sendTimes: snapshotTail(st.sendTimes, sendLimit),
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? snapshotTail(st.stickerCollectTimes, 500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
          preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
          preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          maxDeliveredSeq: clampMaxDeliveredSeqV2(st.maxDeliveredSeq, st.lastUnreadSeq || 0),
          restartWakes: captureWakeCheckpoint(st),
          ...(st.replyTasks?.length ? { replyTasks: normalizeReplyTasks(st.replyTasks, now) } : {}),
          // 【2026-11-13 修·补看死循环】modelSeenSeqs 之前**完全没进这个落盘对象**，
          // 读回时又被硬编码成空 Set ⇒ 「哪些消息已经展示给她」永远为空：
          // 每轮补看都判定「这 100 条全都没看过」，于是每 10 秒重排一次 catchup，
          // 她每轮只活 10 秒、来不及调 wait/mark_read，水位永远不推进（实测 20:42 起）。
          modelSeenSeqs: Array.from(st.modelSeenSeqs || [])
            .filter((n) => Number.isSafeInteger(n) && n > 0).slice(-500),
          // 【2026-11-14 修·退避不落盘】这两个字段原来完全不在白名单里，
          // 11-13 加的「连续未推进就指数退避」只活在内存在，重启即归零。
          catchupLastAckSeq: st.catchupLastAckSeq || 0,
          catchupStallCount: st.catchupStallCount || 0,
          // 【2026-11-14】自动收尾排队态必须落盘：guard 经常重拉进程，排队态只活内存的话，
          // 她一表态就丢，闸门又得让她重新表态——等于白排一次。
          autoClosePending: null, // 兜底已拆除，恒为 null
          // 记忆按槽存（owner=管理员那一路 / guest=群友那一路），不再是一份共用。
          memory: {
            owner: memoryBucketSnapshot(st, 'owner'),
            guest: memoryBucketSnapshot(st, 'guest')
          },
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
        // Callers may mutate nested fields in place. Compare values, never references.
        const previous = savedRows.get(key);
        const { text, updates } = serializeStateRow(row, previous?.fields);
        if (previous?.text !== text) {
          dirty = true;
          const fields = previous?.fields ? { ...previous.fields, ...updates } : updates;
          changes.set(key, { text, member: JSON.stringify(String(key)) + ':' + text, fields });
        }
      }
      if (!dirty) return true;
      // Nothing enters the committed cache until the complete snapshot is durable.
      for (const key of savedRows.keys()) {
        if (!socialV2.conversations.has(key)) removed.push(key);
      }
      const members = [];
      for (const key of socialV2.conversations.keys()) {
        members.push((changes.get(key) ?? savedRows.get(key)).member);
      }
      const snapshot = '{"paused":' + JSON.stringify(socialV2.paused) + ',"conversations":{' + members.join(',') + '}}';
      atomicWriteTextSynced(SOCIAL_V2_FILE, snapshot);
      // Commit cached versions only after fsync + rename. A failed save remains dirty.
      for (const key of removed) savedRows.delete(key);
      for (const [key, value] of changes) savedRows.set(key, value);
      savedPaused = socialV2.paused;
      mirrorChanges(changes, removed);
      return true;
    } catch (error) {
      log('保存 socialV2 状态失败:', error?.message ?? error);
      return false;
    }
  }

  return {
    socialV2, seenForwardIds, getSocialV2State, peekSocialV2State, loadSocialV2State, saveSocialV2State,
    defaultWakeConfigV2, refreshAllDefaultWakeConfigsV2, ensureWakeableV2,
    resetCheckpoint() {
      savedRows.clear();
      savedPaused = false;
      rebuild = true;
      mirrorChanges(savedRows, []);
    },
    closeMirror() { mirror?.close(); mirror = null; rebuild = true; },
    get writable() { return socialV2Writable; }
  };
}

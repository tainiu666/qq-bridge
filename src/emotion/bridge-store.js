// 情绪库持久化、防抖保存、观察/回放与唤醒提示渲染（从 bridge.js 拆出）。
// 依赖全部由 bridge.js 注入，保留测试夹具对 fs/时间/log/情绪函数的替换能力。
export function createBridgeEmotionStore({
  stateDir,
  emotionFile,
  attitudeFile,
  fs,
  atomicWriteJson,
  readEmotionFile,
  writeWithBackup,
  normalizeEmotionStore,
  emptyEmotionStore,
  migrateAttitudeStore,
  normalizeEmotionConfig,
  createEmotionReplay,
  observe,
  ownerIntervention,
  formatEmotionPrompt,
  log = () => {},
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
let emotionMigrationNote = 0;
let emotionMigrationError = '';

function writeEmotionFile(store) {
  // 【2026-11-11 修·P2】原来用固定名 emotion.json.tmp + renameSync 无重试：
  // Windows 上 rename 覆盖会被 EPERM/占用打断（代码自己在别处注明过这个坑），
  // 而且固定 tmp 名两次并发写会互相踩。改用全仓统一的 atomicWriteJson（随机 tmp + renameWithRetry）。
  // 2026-12-25：写入前把上一份可解析的库滚成 emotion.json.bak，主文件损坏时可回退。
  writeWithBackup(emotionFile, store, { write: atomicWriteJson });
}

// 情绪：进程启动读一次，之后内存里维护，落盘走 800ms 防抖（改名写入，避免写一半被读到）。
// 【2026-11-18 修·P1】读取失败与「文件不存在」必须分开：原来任何一次读失败（BOM、被占用、
// 写了一半、权限）都落进同一条迁移/空库分支，紧接着就 writeEmotionFile 覆盖 —— 一个 BOM
// 就能把一个月的好感静默清零，而且全程零日志。现在非 ENOENT 一律进只读降级，绝不覆盖。
let emotionLoadError = null;
let emotionWritable = true;
let emotionDegradeLogged = false;
let emotionStore = (() => {
  const loaded = readEmotionFile(emotionFile);
  if (loaded.status === 'ok' || loaded.status === 'recovered') {
    if (loaded.status === 'recovered') {
      log('[emotion] 主库读取失败，已从 emotion.json.bak 恢复：' + String(loaded.error?.message || loaded.code || '未知原因'));
    }
    return normalizeEmotionStore(loaded.value);
  }
  if (loaded.status === 'corrupt') {
    emotionLoadError = String(loaded.error?.message || loaded.code || '未知原因');
    emotionWritable = false;
    return emptyEmotionStore();
  }
  // 没有 emotion.json = 第一次上线：把老的记仇名单整份搬过来（分数、骂人原话都留着），
  // 好感按「记了多少仇」折成负值。这里不能调 saveEmotionStore（emotionStore 还没赋完值，会 TDZ），
  // 所以直接写到文件里。
  try {
    const migrated = migrateAttitudeStore(JSON.parse(fs.readFileSync(attitudeFile, 'utf8')), Date.now());
    const moved = Object.keys(migrated.users || {}).length;
    if (moved > 0) {
      try { writeEmotionFile(migrated); } catch (error) { emotionMigrationError = String(error?.message ?? error); }
      emotionMigrationNote = moved;
    }
    return migrated;
  } catch {}
  return emptyEmotionStore();
})();
let emotionSaveTimer = null;
let emotionDirty = false, emotionSavedAt = 0, emotionWriteFailed=false;

function emotionWritableNow() {
  // 只读降级期间一律不落盘，否则空库会盖掉读不出来的真实情绪库
  if (!emotionWritable) {
    if (!emotionDegradeLogged) {
      emotionDegradeLogged = true;
      log('[emotion] 情绪库读取失败，进入只读降级（本次运行不改写 emotion.json）：' + (emotionLoadError || '未知原因'));
    }
    return false;
  }
  return true;
}

// 防抖到期或退出时同步保存。写入失败时保留待保存状态。
function flushEmotionStore(background=false) {
  if (emotionSaveTimer) clearTimeoutFn(emotionSaveTimer);
  emotionSaveTimer = null;
  if (!emotionDirty || !emotionWritableNow()) return false;
  try {
    writeEmotionFile(emotionStore);
    emotionDirty = false;
    emotionWriteFailed=false;
    emotionSavedAt=Date.now();
    emotionReplay.persist(background);
    return true;
  } catch (error) {
    emotionWriteFailed=true;
    log('⚠️ 保存情绪状态失败：' + (error?.message ?? error));
    return false;
  }
}

function saveEmotionStore() {
  if (!emotionWritableNow()) return;
  emotionDirty = true;
  if (emotionSaveTimer) return;
  emotionSaveTimer = setTimeoutFn(()=>flushEmotionStore(true), 800);
  if (typeof emotionSaveTimer.unref === 'function') emotionSaveTimer.unref();
}
/** 情绪配置 = 新参数（socialV2.emotion）叠老记仇参数（socialV2.attitude，老配置照样生效）。 */
function emotionCfgOf(cfg) {
  return {...normalizeEmotionConfig(cfg?.socialV2?.emotion, cfg?.socialV2?.attitude),ownerQQ:cfg?.ownerQQ};
}

/**
 * 吃一条进来的消息，更新心情 + 关系 + 记仇。
 * 只有 reserved2（仿真人格）才需要。情绪不是关键词回放，是三样东西乘出来的：
 * 这条消息是什么事件（appraise）→ 她信谁（主人/熟人/路人权重）→ 距上次同类事件多久（疲劳）。
 * 所以同一句「老公」第一次让她心跳，第五次只觉得又来了。
 */
const pendingConcern = new Map();
const emotionReplay = createEmotionReplay(emotionWritable ? stateDir : null,msg=>log('[情绪] '+msg));

function recordEmotionV2(cfg, key, input) {
  try {
    const eCfg = emotionCfgOf(cfg);
    if (!eCfg.enabled) return null;
    const observed = {
      dedup:true, messageId: input?.messageId, context: input?.context, hint: input?.hint,
      cfg: eCfg,
      convKey: key,
      userId: input?.userId,
      name: input?.name,
      text: input?.text,
      targetText: input?.targetText,
      addressedToSelf: input?.addressedToSelf,
      addressedToOther: input?.addressedToOther,
      isOwner: input?.isOwner,
      hasMedia: input?.hasMedia,
      stickerOnly: input?.stickerOnly,
      isPoke: input?.isPoke,
      atMs: Number(input?.atMs) || Date.now()
    };
    if (input.isOwner && (!input.addressedToOther || input.addressedToSelf) && !String(input.text||'').trimStart().startsWith('/')) {
      const action=ownerIntervention(input.text);
      if (action) observed.intervention=action;
    }
    const capture = emotionReplay.capture(emotionStore, eCfg, observed, input?.seq, input?.messageId);
    const result = observe(emotionStore, observed);
    // changed 只代表有事件；mutated 连「只更新了最后来消息时间 / 主人平静安抚」也算。
    if (!result?.changed && !result?.mutated) return result;
    saveEmotionStore();
    emotionReplay.record(observed, eCfg, capture, result, emotionStore);
    if (!result.changed) return result;
    const events = (result.events || []).map((e) => e.label).join('/');
    const before = result.snapshotBefore?.mood || {};
    const after = result.snapshotAfter?.mood || {};
    const moved = Object.keys(after)
      .filter((p) => Math.abs((after[p] || 0) - (before[p] || 0)) >= 0.03)
      .map((p) => p + ' ' + Number(before[p] || 0).toFixed(2) + '→' + Number(after[p] || 0).toFixed(2));
    log('[情绪] ' + key + ' ' + (input?.name || input?.userId || '?') + '：' + (events || '无事件') +
      (moved.length ? '｜' + moved.join(' ') : '') +
      '｜心情值 ' + (result.snapshotAfter?.valence ?? 0) + ' 主导 ' + (result.snapshotAfter?.dominant || '-') +
      (result.relation ? '｜关系 ' + result.relation.label + ' ' + result.relation.affinity : ''));
    return result;
  } catch (error) {
    log('⚠️ 情绪更新失败：' + (error?.message ?? error));
    return null;
  }
}

const GROUP_REPLY_TONE_V2 = 'address 的 self/name 指 @ 或引用你/叫你，other 指别人，discussion 只提到你，declined 不要接。previousAddress=other 表示短补句仍接着对别人说话，不是找你。逐条看你要回的那条消息的 isOwner 判断发言人，换人就换语气。按 replyToSeq 引用和 threadSeq 话题连读，previousBySender 只提示同一人前句。以更正为准，看清谁比谁高或低。回复用 targetSeq 对准原话。回主人先接住原话，亲近、坦率、软。明确在逗你就顺着玩笑接。认真指出作品或做事的问题时，先回应具体反馈，有修改要求就接着做。事实有出入就平和说清。别连着反驳、反问顶回去，也别甩锅、阴阳或把群友的火气带给他。回群友用普通群聊语气，善意接话或道谢就自然回应，作品反馈也就事论事。';

/** 进唤醒提示词的心情与关系。接主人时只给心情读数。 */
function formatEmotionV2(cfg, key, { text, followUpUserId, targetUserId, ownerReply = false } = {}) {
  try {
    pendingConcern.delete(key);
    return formatEmotionPrompt(emotionStore, key, emotionCfgOf(cfg), {
      text, onConcern:target=>pendingConcern.set(key,{target,at:Date.now()}),
      ownerQQ: String(cfg?.ownerQQ ?? ''),
      ownerLabel: '爸爸（主人）',
      ownerReply, targetUserId, followUpUserId,
      nowMs: Date.now()
    });
  } catch (error) {
    log('⚠️ 渲染情绪失败：' + (error?.message ?? error));
    return '';
  }
}

  return {
    emotionStore,
    emotionReplay,
    pendingConcern,
    GROUP_REPLY_TONE_V2,
    get emotionWritable() { return emotionWritable; },
    get emotionWriteFailed() { return emotionWriteFailed; },
    get emotionSavedAt() { return emotionSavedAt; },
    takeMigrationNotes() {
      const out = { note: emotionMigrationNote, error: emotionMigrationError };
      emotionMigrationNote = 0;
      emotionMigrationError = '';
      return out;
    },
    flushOnExit() {
      if (emotionDirty) flushEmotionStore();
      else if (emotionWritable) emotionReplay.persist();
    },
    emotionCfgOf, recordEmotionV2, formatEmotionV2, saveEmotionStore, flushEmotionStore,
  };
}

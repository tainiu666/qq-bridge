import { resolveInstalledPreset, synchronizePreset } from './preset-sync.js';
import { renderPatch } from '../scripts/build-agent-preset-patches.mjs';
// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from './role-card.js';
import { activeWindowState, formatWait } from './active-window.js';
import { describeAttitude, detectSoothe, listAttitude } from './attitude.js';
// 情绪引擎：老 attitude.js 只留「认脏话/认哄/骂人分档」这三件小事，心情和关系全部搬到 emotion.js。
import { describeEmotion, emptyEmotionStore, formatEmotionPrompt, forgive, grudgeHeatOf, migrateAttitudeStore, personChillOf, personHeatOf, personWarmthOf, normalizeEmotionConfig, normalizeEmotionStore, noteSelfSpoke, observe, resetMood, snapshotOf, sootheMood, voiceToneParams } from './emotion.js';
import { imageLookup, hotList } from './lookup.js';
import { bingImageSearch, findCoserOnX, lookupImage, pickBestImage, xSearch } from './image-lookup.js';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken, resolveLiveDshBaseUrl } from './dsh-client.js';
// 桌面版每次启动换随机端口：这条链路扫候选端口找到真实 baseUrl（cfg.dsh.baseUrl 只当线索）。
import { discoverDshBaseUrl } from './dsh-endpoint.js';
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from './md-to-plain.js';
import { listProfiles, switchPatch, learnAndInstall } from './voice-clone.js';
import { singSong } from './singing.js';
import { SENSITIVE_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { compactModelMessage, describeAge, sanitizeUntrustedText } from './qq-model-view.js';
import { safeFetchBuffer, safeFetchRawBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { normalizeImageForModel } from './media-normalize.js';
import { videoToFrameGrid, VIDEO_DEFAULTS, looksLikeVideo } from './video-frames.js';
// 智能体「自己上网看」：贴吧这类必须过 JS 挑战的站点走 headless 浏览器，外链视频走 yt-dlp+抽帧。
import { readPage, findBrowser } from './web-read.js';
import { browseWithCookies, extractItems, itemsFromText } from './web-browse.js';
import { downloadVideo } from './media-fetch.js';
import { downloadDouyinVideo, isDouyinUrl, makePlayCache, pairPlayUrls } from './douyin.js';
import { AUDIO_EXTS, cleanupTemp, describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles, parseTargetKey, processAudioVolume, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from './send-voice-lib.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
import { hardenDir, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse, forwardPreviewText } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
// 大肥鱼表情包（dsh-nekowhale-stickers）：正文里的 [sticker:名字] 由发送侧落地成一张 GIF 表情。
import { parseStickerMarkers, resolveSticker, ensureStickerFile, stickerPromptHint } from './nekowhale-stickers.js';
import { createTokenLedger } from './token-ledger.js';
import { listenRecord, renderVoiceLine, warmupAsr } from './voice-listen.js';
import { searchIndex, getTracks, learnStyle, listStyles, getStyle } from './asmr.js';
import {
  loadSlang,
  saveSlang,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  createSlangEntry,
  mergeEvidence,
  normalizeSlangScope,
  slangScopeVisible,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES
} from './slang-learner.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  findStickerByText,
  stickerForScope,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint,
  applyStickerNote,
  markStickerUsed
} from './sticker-lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
// 抖音无水印播放直链缓存（yt-dlp 在本机对抖音不可用，改走浏览器接口 + 直链取流）。
const douyinPlayCache = makePlayCache(path.join(STATE_DIR, 'douyin-play.json'));
// 识图 / X 搜索都要开真浏览器，十几秒一轮；串行跑，别让几个请求同时开浏览器打架。
let imageLookupBusy = false;
let xSearchBusy = false;
// 找鸡：key -> { at, name, handle, url, image, ... }，这一轮在 X 上真搜到的结果。
// buildWakePromptV2 的 findchicken 分支优先用它（真 handle + 真原图 + 真推文链接），搜不到才退回自由搜图。
const findChickenFound = new Map();
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');

// 【按对象分会话】群聊里「管理员触发」和「群友触发」各用一个 DSH 会话，两边的对话历史互不可见。
// 为什么必须分会话：同一个会话里管理员那一轮的人格台词会一直留在历史里，群友那轮哪怕换了角色卡，
// 模型也会照着上一轮的示范继续演（实测 2026/10/29 09:55 群友发话，她仍回「主人要怎么罚人家都行」）。
// 提示词压不住历史示范，只能从会话层面隔离。私聊不分槽（只有管理员一个人）。
const GUEST_SLOT_SUFFIX = '.guest';
// 【自习槽】每日自习轮有自己独立的 DSH 会话，不和群聊抢 guest 槽（群里一说话自习轮就会被判繁忙而丢）。
const STUDY_SLOT_SUFFIX = '.study';
// 日志/界面里给槽贴个人话标签：同一个群两个会话，日志只打群号根本分不清谁在说话。
function slotLabelOf(key) {
  const s = String(key ?? '');
  if (s.endsWith(STUDY_SLOT_SUFFIX)) return '自习槽';
  if (s.endsWith(GUEST_SLOT_SUFFIX)) return '群友槽';
  return s.startsWith('private:') ? '私聊' : '管理员槽';
}

// 【输入宽容】群里两个槽的 key 长这样：group:123.guest。模型和操作者常直接把槽 key 当 target 填进来，
// 于是被「target 格式应为 group:群号 或 private:QQ号」挡回去。校验前先剥槽后缀 ——
// 槽只决定用哪个 DSH 会话/人格，发送与查询的目标永远是那个会话本身。
function normalizeConvKeyInput(value) {
  return String(value ?? '').trim().replace(/[.#:~](guest|study)$/i, '');
}

// 兼容旧命名（#guest / #study）：老 sessions.json / role-injected.json 里还留着这类 key，
// 迁移完成前必须照样能剥，否则那些槽会被当成独立会话、群友槽白重建一次。
const LEGACY_SLOT_SUFFIXES = ['#guest', '#study'];
function baseKeyOfConv(key) {
  const s = String(key || '');
  for (const suf of LEGACY_SLOT_SUFFIXES) {
    if (s.endsWith(suf)) return s.slice(0, -suf.length);
  }
  if (s.endsWith(STUDY_SLOT_SUFFIX)) return s.slice(0, -STUDY_SLOT_SUFFIX.length);
  return s.endsWith(GUEST_SLOT_SUFFIX) ? s.slice(0, -GUEST_SLOT_SUFFIX.length) : s;
}
function slotKeyForScope(key, scope) {
  const s = String(key || '');
  if (scope === 'study') {
    if (!s.startsWith('group:')) return s;
    return s.endsWith(STUDY_SLOT_SUFFIX) ? s : s + STUDY_SLOT_SUFFIX;
  }
  // 【单槽 2026-10-29】群里只留一个上下文、一个人格（小鲸鱼）：不再派生 .guest 槽。
  // scope（这一枪是谁触发）照算，用来决定称呼/回谁，但不再影响会话归属。
  if (s.endsWith(GUEST_SLOT_SUFFIX)) return s.slice(0, -GUEST_SLOT_SUFFIX.length);
  return s;
}
// 【记忆分槽的锚点】轻量记忆按「谁在说话」分成管理员槽/群友槽（见 memoryBucketOf）。
// 不能靠模型在参数里自报 scope（它会忘、会写错、会在两轮之间串），所以用一枚由基础 token
// 确定性派生的「槽 token」来标识：每个 DSH 会话槽下发的那枚 token 天然指向自己的那份记忆。
// 派生而不是随机生成，是为了不必额外持久化 —— 基础 token 一换（retireSession 轮换），
// 旧槽 token 自动失效，重放的旧上下文里那枚也再进不来。
function slotTokenOf(baseToken, scope) {
  const base = String(baseToken ?? '');
  if (!base) return '';
  const name = scope === 'owner' ? 'owner' : 'guest';
  return crypto.createHash('sha256').update(`qq-bridge-slot|${base}|${name}`).digest('hex').slice(0, 40);
}
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// ── 她的情绪 ────────────────────────────────────────────────────────────────
// 一个文件装两样东西：每个会话「此刻什么心情」(convs) + 她心里「每个人在什么位置」(users)。
// 为什么不跟 social-v2.json 放一起：那份是会话运行时状态（未读/唤醒/水位），
// 会被重置和裁剪；心情和关系是长期心理状态，得单独活下来。
const EMOTION_FILE = path.join(STATE_DIR, 'emotion.json');
// 老的记仇名单只当迁移来源，读一次就不再写（文件留着当备份，出问题能对着看）。
const ATTITUDE_FILE = path.join(STATE_DIR, 'attitude.json');
// 迁移日志得等模块全部初始化完再写：这里（165 行附近）调 log() 会撞上 LOG_LINE_MAX 的 TDZ，
// 结果是日志变成「(日志参数无法序列化)」——2026-10-31 21:09 那次启动就这么丢了一行。
let emotionMigrationNote = 0;
let emotionMigrationError = '';

function writeEmotionFile(store) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = EMOTION_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, EMOTION_FILE);
}

// 情绪：进程启动读一次，之后内存里维护，落盘走 800ms 防抖（改名写入，避免写一半被读到）。
let emotionStore = (() => {
  try {
    return normalizeEmotionStore(JSON.parse(fs.readFileSync(EMOTION_FILE, 'utf8')));
  } catch {}
  // 没有 emotion.json = 第一次上线：把老的记仇名单整份搬过来（分数、骂人原话都留着），
  // 好感按「记了多少仇」折成负值。这里不能调 saveEmotionStore（emotionStore 还没赋完值，会 TDZ），
  // 所以直接写到文件里。
  try {
    const migrated = migrateAttitudeStore(JSON.parse(fs.readFileSync(ATTITUDE_FILE, 'utf8')), Date.now());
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

function saveEmotionStore() {
  if (emotionSaveTimer) return;
  emotionSaveTimer = setTimeout(() => {
    emotionSaveTimer = null;
    try {
      writeEmotionFile(emotionStore);
    } catch (error) {
      log('⚠️ 保存情绪状态失败：' + (error?.message ?? error));
    }
  }, 800);
  if (typeof emotionSaveTimer.unref === 'function') emotionSaveTimer.unref();
}

/** 情绪配置 = 新参数（socialV2.emotion）叠老记仇参数（socialV2.attitude，老配置照样生效）。 */
function emotionCfgOf(cfg) {
  return normalizeEmotionConfig(cfg?.socialV2?.emotion, cfg?.socialV2?.attitude);
}

/**
 * 吃一条进来的消息，更新心情 + 关系 + 记仇。
 * 只有 reserved2（仿真人格）才需要。情绪不是关键词回放，是三样东西乘出来的：
 * 这条消息是什么事件（appraise）→ 她信谁（主人/熟人/路人权重）→ 距上次同类事件多久（疲劳）。
 * 所以同一句「老公」第一次让她心跳，第五次只觉得又来了。
 */
function recordEmotionV2(cfg, key, input) {
  try {
    const eCfg = emotionCfgOf(cfg);
    if (!eCfg.enabled) return null;
    const result = observe(emotionStore, {
      cfg: eCfg,
      convKey: key,
      userId: input?.userId,
      name: input?.name,
      text: input?.text,
      targetText: input?.targetText,
      addressedToSelf: input?.addressedToSelf,
      isOwner: input?.isOwner,
      hasMedia: input?.hasMedia,
      stickerOnly: input?.stickerOnly,
      atMs: input?.atMs
    });
    if (!result?.changed) return result;
    saveEmotionStore();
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

/**
 * 管理员哄她（抱抱/亲亲/别气了/点名原谅）：心情顺下去，点名的那位连记仇分一起清。
 * 只认管理员——群友哄不算数（她想怎么记就怎么记）。
 */
function sootheEmotionV2(cfg, key, input) {
  try {
    const eCfg = emotionCfgOf(cfg);
    if (!eCfg.enabled) return null;
    if (!input?.isOwner) return null;
    const verdict = detectSoothe(input?.text);
    if (!verdict.soothe) return null;
    const mood = sootheMood(emotionStore, key, { cfg: eCfg, amount: 0.35 });
    const forgiven = verdict.target ? forgive(emotionStore, key, verdict.target, { cfg: eCfg }) : null;
    if (!mood?.changed && !forgiven?.changed) return { changed: false };
    saveEmotionStore();
    const names = (forgiven?.affected || []).map((a) => a.name).filter(Boolean);
    const eased = (mood?.affected || []).map((a) => a.name + ' ' + a.before + '→' + a.after);
    log('[情绪] 管理员哄她（' + verdict.words.slice(0, 2).join('/') + '）' +
      (eased.length ? '，记仇分 ' + eased.join('、') : '') +
      (names.length ? '，顺手划掉 ' + names.join('、') : ''));
    return { changed: true, mood, forgiven };
  } catch (error) {
    log('⚠️ 哄人逻辑失败：' + (error?.message ?? error));
    return null;
  }
}

/** 进唤醒提示词的那一段：此刻的心情 + 心里对几个人的位置 + 记仇名单（没内容时返回空串）。 */
function formatEmotionV2(cfg, key) {
  try {
    return formatEmotionPrompt(emotionStore, key, emotionCfgOf(cfg), {
      ownerQQ: String(cfg?.ownerQQ ?? ''),
      ownerLabel: '管理员',
      nowMs: Date.now()
    });
  } catch (error) {
    log('⚠️ 渲染情绪失败：' + (error?.message ?? error));
    return '';
  }
}
// 操作者为每个会话预写的「初始提示词」（见 main() 里的 initialPrompts）。
// 单独一个文件：它属于操作者配置，不能随 social-v2.json 的会话状态一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

/**
 * 模式拼写的**唯一**归一入口（输入边界）。
 *
 * `simulation` 是规范名（QSH_PLAN.md §2.1：对用户只暴露 `closed-agent` / `simulation`），
 * `chat` / `reserved` / `reserved2` 是历史拼写 —— 必须继续被**接受**（线上桥接持久化的全局值
 * 就是 `reserved2`），但进程内部一律用历史拼写存储与比较：`currentMode === 'reserved2'` 这类
 * 判断遍布发送闸门、定时器与 preset 解析，把规范名直接塞进 `currentMode` 会让它们全部变成假。
 *
 * 旧写法是 `VALID_MODES = ['chat','closed-agent','reserved','reserved2']`，控制台那处还抄了
 * 一份同样的字面量数组。后果是：在 DSH 设置或 `state/mode.json` 里写 `simulation` 会被**静默
 * 忽略**，`currentMode` 保持上一次的值（进程刚起来时是 `chat`，即一代仿真 —— preset 与工具面
 * 都和二代不同，`v2ToolEnabled` 之类的闸门也不生效）。用户以为切到了仿真，实际跑的是另一套，
 * 而且没有任何日志。规范名与历史名必须在这里收敛成同一个内部值。
 */
const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent'
});
/** 内部合法模式集合（由别名表派生，避免"两份名单各自漂移"）。 */
const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

/** 输入侧归一：返回内部拼写；无法识别返回 null，由调用方 fail-closed。 */
function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

/**
 * 从 DSH `settings.describe` 的一个命名空间里读某个键，**user 层优先、value 回退**。
 *
 * 为什么不能只读 `value`：DSH 0.2.0-rc.2 的 `settings/update` 写入的是 user 层
 * （profile patch 的显式 config），当次进程内 `describe().value`（取自插件 fiber 的
 * 运行配置）**不会更新**，要重启 DSH 才变。控制台切模式后 5 秒一次的 `refreshMode()`
 * 会读回旧 `value`，把刚选的模式改回去（issue #22，实测复现）。
 * 写哪读哪：`user` 里有显式值就用它，否则回退 `value`（从没写过时 `user` 是空对象，
 * 老行为不变；DSH 以后修好热更新也继续正确）。
 */
function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 读取 config.json，并保证拿到一个**可安全改写的普通对象**。
 *
 * 为什么不是 `readJsonSafe(file, null, true) ?? {}`：控制台这些端点都是
 * 「读整份 config → 改一个字段 → 原子写回」。JSON.parse 对字面量 `null` 是**成功**的，
 * 于是 `file` 可能是 null：`file.socialV2` 直接 TypeError（保存接口 500，且错误信息
 * 完全指不出"配置文件顶层是 null"）；而用 `?? {}` 兜底更糟 —— 回写会把整份配置替换成
 * 只含本次提交字段的新对象，用户的白名单、令牌、模式全被抹掉。
 * 所以：不是普通对象就抛错，让调用方的 try/catch 返回 500（与各端点注释里
 * "配置文件损坏时直接 500，绝不回写" 的既有约定一致）。
 */
function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

/**
 * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
 * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
 * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
 */
function renameWithRetry(from, to, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置，也避免固定临时名被并发/符号链接攻击利用。
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    // 失败时别把随机名临时文件留在 state/ 里当垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子写文本文件。
function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Administrators」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件读写 ────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 8000（2026-10 起：小鲸鱼卡补了形象/圈层/白饭-token/开发事件梗，6000 会把
// 末尾「你的样子」整段截掉——截断点落在卡尾而不是卡中，比调大预算更危险），
// 仍是每条约 6~8k token 的成本护栏；可用 config.json 的 role.maxInjectChars 调整
// （1000~20000）；启动时由 applyRoleInjectLimit() 写入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
const ROLE_RESERVED_NAMES = new Set(['README']);
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
  }
  // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
  // 2026-10-29 修：原来把整段 untagged 拼成大串再匹配，正则里的空白类会跨行吃掉换行，
  // 于是只要上一行以汉字结尾、下一行以汉字开头就误报「回复示例里有中文空格」。
  // 现在逐行检查，并且只在标题带「回复示例」的小节正文内看行内空白。
  const untaggedSections = parseRoleSections(text).filter((section) => section.mode === 'all');
  const untaggedLines = untaggedSections.flatMap((section) => section.lines);
  if (untaggedLines.some((line) => GEN1_ROLE_LINE_RE.test(line))) {
    warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
  }
  const exampleLines = untaggedSections
    .filter((section) => /回复示例/.test(String(section.heading ?? '')))
    .flatMap((section) => section.lines.slice(1));
  if (exampleLines.some((line) => /[\u4e00-\u9fff][ \t\u3000]+[\u4e00-\u9fff]/.test(line))) {
    warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
// 与「人格」层的边界：
//   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
// 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
// 人格层由桥接每条消息注入，保存即生效。
// 两代仿真各自有独立的预设提示词：一代 qq-chat（空格分条 / [SILENT]），
// 二代 qq-chat-v2（一切皆工具）。控制台可分别查看与修改。
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
const PRESET_BACKUP_KEEP = 10;

/**
 * 控制台的 preset 参数校验：只接受本项目这两个预置名（缺省 = 二代）。
 *
 * 为什么必须在拼路径**之前**校验：main() 里的 resolvePresetName() 在「DSH preset 清单为空」
 * （DSH 还没连上 / 正在启动）时会把调用方给的字符串**原样返回**。那四个 preset 控制台路由
 * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
 * 于是 `preset=..\..\..\x` 会读写/备份 <x>/agent.cordis.yml，越出仓库。
 * 返回 null 由调用方回 400。
 */
function knownPresetName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return PRESET_NAMES.v2;
  return Object.values(PRESET_NAMES).includes(name) ? name : null;
}

function presetSourceYaml(name) {
  return path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function installedPresetYaml(name) {
  return resolveInstalledPreset(name, {home: dshHomeDir(), knownPresetName});
}

function syncInstalledPreset(name, target = installedPresetYaml(name)) {
  return synchronizePreset(name, target, {knownPresetName, sourceFor: presetSourceYaml, renderPatch, writeText: atomicWriteText});
}

// 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
// （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
// 而且它的语义是错的：未知名字静默回退到 qq-chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
// "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
// 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
// 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

function readPresetPromptText(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(ROOT, file)}`);
  const text = fs.readFileSync(file, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
  return { text, prefix };
}

// 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
// 不加前缀会让「还原」列到另一个预设的备份。
function presetBackupPrefix(name) {
  return `${name}.${path.basename(presetSourceYaml(name))}`;
}

function backupPresetFile(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
  fs.copyFileSync(file, dest);
  const prefix = presetBackupPrefix(name) + '.';
  const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
  for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
    try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
  }
  return dest;
}

function listPresetBackups(name) {
  try {
    const prefix = presetBackupPrefix(name) + '.';
    return fs.readdirSync(PRESET_BACKUP_DIR)
      .filter((f) => f.startsWith(prefix))
      .sort().reverse()
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
  } catch {
    return [];
  }
}

function presetStatus(name) {
  // 只回传控制台需要的信息：不回传 DSH_HOME / 安装副本的绝对路径，减少无谓的信息暴露
  // （路径已经写在服务端日志里，排查时看日志即可）。
  return {
    preset: name,
    label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
    sourceFile: path.relative(ROOT, presetSourceYaml(name)),
    installed: fs.existsSync(installedPresetYaml(name)),
    requiresRestart: true,
  };
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = /^mcp__snowluma__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  // 每一代实际有 3 枚活令牌：基础 token + 两枚记忆槽 token（见 slotTokenOf）。
  // 槽 token 也必须进脱敏集合，否则模型把提示词里那枚复述出来就直接漏到 QQ。
  const genOf = (base) => [base, slotTokenOf(base, 'owner'), slotTokenOf(base, 'guest')].filter(Boolean);
  const cur = genOf(tk);
  const record = CONVERSATION_TOKENS.get(key);
  if (record && record.cur && record.cur[0] === tk) return;
  const prev = record ? record.cur : [];
  for (const old of (record ? record.prev : [])) KNOWN_AGENT_TOKENS.delete(old);
  CONVERSATION_TOKENS.set(key, { cur, prev });
  for (const t of cur) KNOWN_AGENT_TOKENS.add(t);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
    const live = new Set();
    for (const rec of CONVERSATION_TOKENS.values()) {
      for (const t of rec.cur) live.add(t);
    }
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 会话被彻底移除（重置/清空工作区/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const record = CONVERSATION_TOKENS.get(key);
  if (!record) return;
  for (const tk of [...record.cur, ...record.prev]) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 读取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不会取消底层 RPC，
// 因此并发刷新会各自留下一个不可取消的请求。这里做去重，同一时刻只发一个。
let modelCatalogInFlight = null;
// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// DeepSeek provider 明确支持的取值（见 dsh-llm-deepseek：其它值会抛 UNSUPPORTED_REASONING_EFFORT）。
// 'off' 虽然合法（关闭思考），但 QQ 聊天助手依赖思考，控制台不提供该档。
const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!REASONING_EFFORT_OPTIONS.includes(v)) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return v;
}

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
//
// ── 为什么还要片段匹配（不只是整串）────────────────────────────────────────
//
// 整串匹配（`raw.includes(token)`）只拦得住"一次性把整个 token 发出去"。模型只要把
// 同一个 token 拆成两条消息、或者中间插一个字符，整串匹配就全部落空 —— 而拆条恰好是
// 这个桥接**鼓励**的行为（SPACE_SPLIT_HINT：想分多条消息时用空格分隔）。于是：
//
//     qq_send_message({ messages: ['前半段 3f2a1b9c', '后半段 8d4e5f60'] })
//
// 两条各自都不含完整 token，闸门放行，QQ 上拼起来就是完整令牌。
//
// 做法：拿每个已知 token 的**所有 12 字符窗口**去比对。12 是权衡值 —— 足够长到不会
// 在日常聊天里误伤（随机 12 字符 hex 段碰撞概率可忽略），又足够短到拆条后每一段仍能命中。
// 窗口数 = token.length - 11，token 本身是 32 位 hex，即每个 token 最多 21 个窗口。
const TOKEN_FRAGMENT_WIDTH = 12;

/** 文本里是否出现任一已知 token 的任意 12 字符窗口。 */
function hasKnownTokenFragment(text) {
  const value = String(text ?? '');
  if (!value) return false;
  for (const token of KNOWN_AGENT_TOKENS) {
    if (!token || token.length < TOKEN_FRAGMENT_WIDTH) continue;
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i += 1) {
      if (value.includes(token.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
  }
  return false;
}

function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

function ignoredSender(id, cfg) {
  const sender = String(id ?? '');
  if (!sender || sender === String(cfg.ownerQQ ?? '')) return false;
  return Array.isArray(cfg.ignore?.sendQQ) && cfg.ignore.sendQQ.includes(sender);
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  const p = path.join(ROOT, 'config.json');
  const file = readJsonSafe(p, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
  const cfg = {
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      // 多模态模型：DeepSeek-V41-Flash（DSH 模型目录里 inputModalities 含 image）。
      // 旧默认 deepseek-v4-flash-vision-exp 已被取代；config.json 未配置时用此兜底。
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
      autoDiscoverPort: true,
      ...(file.dsh ?? {})
    },
    snowluma: { wsUrl: 'ws://127.0.0.1:3001', accessToken: '', ...(file.snowluma ?? {}) },
    // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    // 作息窗口：以前只读模块默认规则（config.json 里写了也不生效），这里接上配置，
    // 不写 activeWindow 时仍然回落到 src/active-window.js 的 DEFAULT_ACTIVE_WINDOW。
    activeWindow: file.activeWindow,
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    // 生图通道（QQ 里让 AI 画图）：provider / apiKey / baseURL / model / size。
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
    },
    ignore: { sendQQ: normalizeIdList(file.ignore?.sendQQ ?? file.ignore?.senders ?? []) },
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3100,
    consoleToken: file.consoleToken ?? '',
    // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价。
    pricing: file.pricing ?? null,
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    slang: {
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      learnerPreset: 'qq-chat',
      workspaceTitle: 'QQ 黑话学习',
      autoResearch: true,
      ...(file.slang ?? {})
    },
    social: {
      enabled: true,
      // 启动阶段（观望）
      triggerProbability: 0.1,        // 普通消息触发进入活跃的概率
      contextWindow: 20,              // 触发/活跃回复时附带的上下文条数
      // 活跃阶段（对话进行中）
      activeCheckMinMs: 10 * 1000,    // 活跃期检测间隔范围（当前控制台保存值）
      activeCheckMaxMs: 30 * 1000,
      activeReplyDelayMinMs: 2 * 1000, // 活跃期回复延迟范围（当前控制台保存值）
      activeReplyDelayMaxMs: 8 * 1000,
      // 活跃超时主动退出（防止活跃群中一直保持活跃）
      activeDurationEnabled: true,     // 总开关：是否启用“活跃超过时长后主动收尾退场”
      activeDurationMinMs: 15 * 60 * 1000, // 活跃状态最长持续时间下限（进入活跃那一刻起算，分钟）
      activeDurationMaxMs: 30 * 60 * 1000, // 活跃状态最长持续时间上限（分钟）
      // 冷场处理
      idleWindowMs: 6 * 60 * 1000,    // 活跃期多久没人说话算冷场
      idleRetryProbability: 0.25,     // 冷场时 AI 继续说一句（试探群友意愿）的概率
      idleRetryWaitMs: 2 * 60 * 1000, // 试探后等待回应的窗口，仍无人说话则 100% 回观望
      // 二期：观望阶段主动开话题（第三种触发）
      proactiveEnabled: true,         // 总开关
      proactiveIdleThresholdMs: 30 * 60 * 1000, // 群安静多久才进入可判定状态
      proactiveCheckMinMs: 45 * 60 * 1000,      // 判定间隔范围
      proactiveCheckMaxMs: 90 * 60 * 1000,
      proactiveProbability: 0.2,      // 每次判定的成功概率（小概率开口）
      // 选择性沉默/退让
      skipProbability: 0.15,          // 普通闲聊沉默概率（当前控制台保存值）
      surrenderProbability: 0,        // 已弃用：桥接不再直接生成退让短句（避免割裂），保留字段兼容旧配置
      // 摘要与展示
      maxReplyChars: 500,             // 单条 QQ 消息安全长度上限（防 AI 出 bug；分句交给 AI 用空格控制）
      mustReplyKeywords: ['deepseek', '小鲸鱼', '大肥鱼', '鲸鱼', 'd指导', '在吗'],
      // 真人式多消息分条发送：按空格分句，AI 用空格表示“这里要分成下一条”
      burstEnabled: true,             // 总开关：是否允许按空格拆成多条 QQ 消息
      burstIntervalMinMs: 1000,       // 条间随机间隔下限（毫秒）
      burstIntervalMaxMs: 3000,       // 条间随机间隔上限（毫秒）
      longGapProbability: 0.1,        // 长间隔概率（当前控制台保存值）
      longGapMinMs: 2500,             // 长间隔下限（当前控制台保存值）
      longGapMaxMs: 5000,             // 长间隔上限（当前控制台保存值）
      ...(file.social ?? {})
    },
    socialV2: {
      enabled: true,
      autoReplyCheckMs: 30000,
      agentPreset: 'qq-chat-v2',
      provideRecommendations: true,
      tools: {
        getPrompt: true,
        getUnread: true,
        getRecent: true,
        socialState: true,
        sendGroup: true,
        sendPrivate: true,
        reply: true,
        sendBurst: true,
        sendMessage: true,
        waitMessages: true,
        feedback: true,
        getMyRecent: true,
        getMessageDetail: true,
        getActiveMembers: true,
        setWakeConfig: true,
        markRead: true,
        memory: true,
        getImages: true,
        getForwardMsg: true,
        sendPoke: true,
        listStickers: true,
        getStickerImage: true,
        sendSticker: true,
        setStickerRemark: false,
        stickerNote: true,
        collectSticker: true,
        getSelfImage: true
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,      // 沉睡前强制观察窗口开关：防止 AI 聊两句就潜水
        preSleepWaitMs: 300000,          // 默认沉睡前至少等待/观察 5 分钟（后台可调）
        recommendedDefaultInfinite: true, // 默认下一次唤醒是否无限期（true=永久潜水等条件；false=有限时长）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        recommendedProbability: 0.05,
        recommendedKeywords: ['小鲸鱼', 'DeepSeek', 'deepseek', 'DS', 'D老师', 'd老师', 'D指导', 'd指导', 'D师傅', 'd师傅', '深度求索', '大肥鱼', '鲸鱼', 'DeepSeek V3', 'DeepSeek R1', 'R1'],
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        recommendedHint: '如果你要潜水，推荐先调用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话就可以设置下一次唤醒并沉睡；若期间有人发新消息，先查看 newMessages，判断不需要你参与可直接沉睡，若参与了则下次想睡需再等观察窗口。潜水时长推荐 5~120 分钟，普通消息概率 0.05；@/名字/关键词/提问唤醒建议保持开启。需要等特定某人/某几人时，可额外设置 triggers.speakerIds。',
        batchWindowMs: 8000,
        maxWakePerMinute: 1,
        maxWakePerHour: 12,
        noActionLimit: 3,
        maxWakeConfigReminders: 2
      },
      send: {
        burstEnabled: true,
        burstMaxMessages: 8,
        burstIntervalMinMs: 1000,
        burstIntervalMaxMs: 3000,
        longGapProbability: 0.2,
        longGapMinMs: 5000,
        longGapMaxMs: 10000,
        maxSendPerMinute: 8,
        maxSendPerHour: 60,
        maxMessageChars: 500,
        maxGapMs: 10000,
        gapBaseMs: 800,
        gapPerCharMs: 20,
        recommendedHint: '普通闲聊建议一次 1~3 条，条间 1~3 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。'
      },
      wait: {
        defaultMs: 30000,
        minMs: 5000,
        maxMs: 600000,
        defaultQuietMs: 8000,
        minQuietAfterNewMs: 10000   // 收到新消息后至少再等这么久（默认 10 秒），防止抢话
      },
      sticker: {
        enabled: true,             // 表情包体系总开关
        syncTtlMs: 60000,          // QQ 收藏表情刷新缓存 TTL（毫秒）
        maxListCount: 100,         // qq_list_stickers 单次最大返回数
        includeInPrompt: true,     // 是否在 qq_get_prompt / 唤醒提示里附带表情摘要与策略
        promptMaxStickers: 8,      // 提示里最多列出的常用表情数
        collect: {
          enabled: true,           // AI 收藏他人表情总开关
          maxPerMinute: 2,         // 每分钟最多收藏次数
          maxPerHour: 10,          // 每小时最多收藏次数
          maxRemarkChars: 20       // 收藏时备注最大长度
        }
      },
      proactive: {
        enabled: true,
        checkIntervalMinMs: 30 * 60 * 1000,
        checkIntervalMaxMs: 90 * 60 * 1000,
        idleThresholdMs: 15 * 60 * 1000,
        probability: 0.3
      },
      feedback: {
        maxLength: 500,
        notifyOwnerOnError: false
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 12,
        wakeRecentLimit: 4,
        wakeMaxChars: 6000
      },
      // 操作者在控制台为单个会话预写的「初始提示词」的字数上限（只在首次唤醒时注入一次）。
      // 它不是安全边界，只是防止误粘贴一篇长文把首次唤醒的 prompt 撑爆。
      initialPromptMaxChars: 2000,
      // 图片/表情（含动图）的数量与体积上限。QQ 的动图表情常见 1~4MB，
      // 旧的 4MB 单条总上限会误伤；这里默认 8MB，仍受 DSH 的 20MB/64MP 限制约束。
      media: {
        maxBytes: 8 * 1024 * 1024,
        maxPixels: 64_000_000,
        maxCount: 5
      },
      ...(file.socialV2 ?? {})
    }
  };

  // socialV2.tools 需要与默认值深度合并：旧 config.json 若缺少新增工具开关，
  // 不能因为外层 spread 覆盖而丢失默认开关。
  cfg.socialV2.tools = {
    getPrompt: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    setWakeConfig: true,
    markRead: true,
    memory: true,
    slangQuery: true,
    slangSubmit: true,
    getImages: true,
    getForwardMsg: true,
    sendPoke: true,
    listStickers: true,
    getStickerImage: true,
    sendSticker: true,
    setStickerRemark: false,
    stickerNote: true,
    collectSticker: true,
    getSelfImage: true,
    sendVoice: false,
    ...(cfg.socialV2.tools ?? {})
  };

  // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
  // dir 为相对仓库根目录的语音库路径；AI 的 qq_send_voice 默认只能从这个目录取文件，
  // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
  //
  // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
  // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
  // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 15,
    maxPerHour: 120,
    maxPerDayGroup: 60,
    maxPerDayPrivate: 100,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    // [tts] 语音合成：给一句话就能发语音。默认开启（离线用 Windows 内置中文语音，
    // 不需要任何 API key）。音色可选 Microsoft Huihui / Yaoyao（女声）、Kangkang（男声）。
    tts: { enabled: true, script: 'scripts/tts-winrt.ps1', voiceMatch: 'zh-CN', rate: 1, volume: 100, maxChars: 200, keep: 60 },
    ...(cfg.socialV2?.voice ?? {})
  };

  // socialV2.sticker.collect 也需要深度合并，避免旧配置缺失 collect 子项时丢默认值。
  cfg.socialV2.sticker = {
    enabled: true,
    syncTtlMs: 60000,
    maxListCount: 100,
    includeInPrompt: true,
    promptMaxStickers: 8,
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    },
    ...(cfg.socialV2?.sticker ?? {}),
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    }
  };

  // socialV2.media：图片/表情的数量与体积上限。旧配置没有这一段，必须深度合并出默认值，
  // 否则 `{...defaults, ...file.socialV2}` 里缺失的 media 会取到 undefined（等于无上限判断）。
  cfg.socialV2.media = {
    maxBytes: 8 * 1024 * 1024,
    maxPixels: 64_000_000,
    maxCount: 5,
    ...((cfg.socialV2?.media && typeof cfg.socialV2.media === 'object' && !Array.isArray(cfg.socialV2.media)) ? cfg.socialV2.media : {})
  };

  // socialV2.initialPromptMaxChars：会话「初始提示词」的字数上限。config.json 是用户可编辑的，
  // 手工写进字符串/负数/超大值时要收敛到安全区间，否则要么保存接口永远报"过长"，要么等于没上限。
  {
    const raw = Number(cfg.socialV2?.initialPromptMaxChars);
    cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
      ? Math.min(8000, Math.max(100, Math.round(raw)))
      : 2000;
  }

  // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
  // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
  // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
  // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
  cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
  if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  try {
    cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }

  // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
  cfg.role = {
    maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT,
    // 每 N 次唤醒注入一次完整角色卡；其余唤醒只给一行提醒（省 token）。
    // 0/1 = 每次都注入（旧行为）；默认 4。
    injectEveryNWakes: 4,
    // 同一次唤醒内 buildWakePromptV2 会跑两次，这个窗口内的重复构建沿用上次判定（0 = 关闭去重）
    injectDedupeWindowMs: 8000,
    ...(file.role ?? {})
  };
  roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
  if (roleInjectMaxChars !== cfg.role.maxInjectChars) {
    log(`人格注入上限已按范围校正为 ${roleInjectMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
  }

  return cfg;
}

// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let state = { sessions: {} };
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
// 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
}
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) return; // 见 loadState：读失败/损坏时绝不回写，避免把丢失变成永久
  atomicWriteJson(STATE_FILE, state);
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建锁文件：把 PID 一次性写入（flag 'wx'），避免“先建空文件再写 PID”的窗口被第二个进程当作过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 锁文件已存在：检查 PID 是否仍存活；内容为空视为过期锁（仅兼容旧版本遗留），删除后重试一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 没抛异常只说明「存在某个持有该 PID 的进程」，不能证明那就是桥接
          // （PID 被回收给别的程序时会误判），所以再加一道端口探测。
          if (!consolePortInUse()) stale = true;
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 该 PID 属于受保护/系统进程（权限不足，无法发信号）。
            // 这**不能**证明桥接还在跑，但旧逻辑把它当成「已有实例」直接 exit(2)：
            // 一旦锁文件里的 PID 被系统回收给一个受保护进程，桥接就永久起不来，
            // 而且提示信息把人引向「已有实例在运行」这个错误方向。
            // 这里改成按「疑似过期」处理，但要先确认控制台端口没有被占用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
              process.exit(2);
            }
            console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

// ── LoRA 全量清单（写进唤醒提示词，每次实时扫目录 + 中文标注）──────────────
// 标注存在 state/lora-cn.json（文件名 -> 中文用途）；新丢进来的 LoRA 没标注也会被列出来，
// 只是显示"未标注"，不用改代码。
let loraCatalogCache = { at: 0, mtimeMs: -1, text: '' };

function loraBaseOf(dir, file) {
  try {
    const fd = fs.openSync(path.join(dir, file), 'r');
    const lenBuf = Buffer.alloc(8);
    fs.readSync(fd, lenBuf, 0, 8, 0);
    const len = Number(lenBuf.readBigUInt64LE(0));
    const head = Buffer.alloc(Math.min(len, 512 * 1024));
    fs.readSync(fd, head, 0, head.length, 8);
    fs.closeSync(fd);
    const meta = JSON.parse(head.toString('utf8').replace(/\u0000+$/, '')).__metadata__ || {};
    return String(meta.ss_base_model_version || meta.ss_sd_model_name || '');
  } catch {
    return '';
  }
}

let fishIdentityCache = { at: 0, mtimeMs: 0, data: null };
function fishIdentity() {
  const file = path.join(STATE_DIR, 'fish-identity.json');
  // 按文件 mtime 判缓存，不按 300 秒计时：爸爸改完 json 要的是「下一张图立刻变」，
  // 旧写法最多要等 5 分钟才刷新，验证时看起来像没生效。
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* 文件不在，退回通用锚 */ }
  if (fishIdentityCache.data && fishIdentityCache.mtimeMs === mtimeMs) return fishIdentityCache.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 没有就退回通用锚 */ }
  fishIdentityCache = { at: Date.now(), mtimeMs, data: data || {} };
  return fishIdentityCache.data;
}

// 画图身份锚：唯一来源是 state/fish-identity.json，别在代码里另写一份
function buildIdentityAnchorLine() {
  const f = fishIdentity();
  const anchor = (f.en && f.en.anchor) || 'same character as the reference image, same face shape, same eye shape and eye color, same hairstyle and hair ornaments, same outfit design';
  const style = (f.en && f.en.style) || 'anime illustration style, 2D anime drawing, cel shading, clean line art, ';
  const cn = (f.cn && f.cn.oneLine) || '';
  return '① 身份句（逐字照抄，这就是她本人的长相，不许自己改一个字）：' + anchor + '\n'
    + (cn ? '   中文对照：' + cn + '\n' : '')
    + '   风格句钉在最前面：' + style + '\n';
}

function buildLoraCatalogLines() {
  const now = Date.now();
  // 目录唯一来源：config.json 的 loraDir —— 和 /api/loras 列表、回执里的体积计算共用同一个字段。
  // 注意这个函数在模块顶层，拿不到 main() 里的 cfg，所以必须自己读一次 config.json。
  let dir = 'F:/Comfy-Desktop/ComfyUI-Shared/models/loras';
  try {
    const conf = readJsonSafe(path.join(ROOT, 'config.json'), {});
    if (conf && conf.loraDir) dir = String(conf.loraDir);
  } catch { /* 用默认路径 */ }
  // 按目录 mtime 判缓存：往 ComfyUI 里丢一个新 LoRA，下一轮就出现在清单里，不用等 5 分钟或重启。
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(dir).mtimeMs; } catch { /* 目录不在，下面按读失败处理 */ }
  if (loraCatalogCache.text && loraCatalogCache.mtimeMs === mtimeMs) return loraCatalogCache.text;
  let cnMap = {};
  try {
    cnMap = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'lora-cn.json'), 'utf8'));
  } catch { /* 没有标注文件就只列文件名 */ }
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((n) => /\.(safetensors|pt|ckpt|bin)$/i.test(n));
  } catch (error) {
    log(`[LoRA] 清单读取失败：${error?.message || error}`);
    return '';
  }
  const order = ['角色', '画风', '风格', '画质', '姿势', '表情', '写实', '未标注'];
  const rankOf = (label) => {
    const i = order.findIndex((p) => label.startsWith(p));
    return i < 0 ? 99 : i;
  };
  const rows = files.map((file) => {
    const base = loraBaseOf(dir, file);
    const qwen = /qwen/i.test(base) || /qwen/i.test(file);
    return { file, label: cnMap[file] || '未标注', qwen };
  });
  rows.sort((a, b) => rankOf(a.label) - rankOf(b.label) || a.label.localeCompare(b.label, 'zh'));
  const lines = [`【素材库·LoRA 全量清单（实时扫到 ${rows.length} 个｜中文 = 用途，右边文件名逐字照抄）】\n`];
  for (const r of rows) {
    lines.push(`${r.label} ｜ ${r.file} ｜ ${r.qwen ? '写实线' : '二次元线'}\n`);
  }
  const text = lines.join('');
  loraCatalogCache = { at: now, mtimeMs, text };
  return text;
}

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
// 配置文件、旧状态和控制台输入都可能带来极大值或非有限数。
// Node 会把溢出的 setTimeout 延迟改成 1ms；周期检查因此可能退化成忙循环。
function boundedTimerDelay(value, fallback = 0, min = 0, max = 86400000) {
  const n = Number(value);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
}
// codeql[js/resource-exhaustion]: boundedTimerDelay 已将延迟限制为 0..86400000ms 的有限整数。
const sleep = (ms) => new Promise((r) => setTimeout(r, boundedTimerDelay(ms)));
const convKey = (kind, id) => `${kind}:${id}`;
const SEND_TIMEOUT_MS = 15000;
// DSH 控制类调用（停任务/归档会话）的超时。这些 await 以前是裸的：DSH 接受了连接但
// 不返回响应时，HTTP handler 永不返回，控制台与群消息一起失去响应（issue #32）。
// 超时后走各自的 catch 记日志，最坏情况只是「这一次重置没做成」，而不是整体挂死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 听懂语音条：QQ 的 record 段默认只会被拍平成「[语音]」，
// 模型对里头说什么完全无知 —— 群里有人发日语语音、发娇喘、发唱歌全等于聋了。
// 这里给配置开个口子（socialV2.voice.listen），默认打开，转不出来就退回「[语音]」。
let voiceListenCache = null;
let voiceListenCacheAt = 0;
function voiceListenOptions() {
  const now = Date.now();
  if (voiceListenCache && now - voiceListenCacheAt < 10000) return voiceListenCache;
  let opts = { enabled: true, lang: 'auto', timeoutMs: 25000 };
  try {
    const c = readJsonSafe(path.join(ROOT, 'config.json'), {});
    const v = c?.socialV2?.voice?.listen || {};
    opts = {
      enabled: v.enabled !== false,
      lang: String(v.lang || 'auto'),
      timeoutMs: Number(v.timeoutMs) || 25000
    };
  } catch {}
  voiceListenCache = opts;
  voiceListenCacheAt = now;
  return opts;
}

async function transcribeRecordSegment(data, messageId) {
  const opts = voiceListenOptions();
  if (!opts.enabled) return '';
  try {
    const res = await listenRecord(ROOT, data, { lang: opts.lang, timeoutMs: opts.timeoutMs, messageId });
    return res?.ok ? renderVoiceLine(res) : '';
  } catch {
    return '';
  }
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true, includeAt = true, messageId = '', transcribeVoice = true } = options ?? {};
  // 有些 OneBot 实现直接把纯文本消息放在 message 字段里（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        // 记账用（includeAt=false）：@ 里的昵称不算她挨骂的内容。
        // 否则「@丑八怪 你说话真难听」会白白背上「丑八怪」那 2 分。
        if (!includeAt) break;
        if (d.qq === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成 QQ 号
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      // 市场表情（mface）在部分网关实现里出现：有 summary 就用它，别让模型只看到 "[mface]"。
      case 'mface': out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`); break;
      case 'image': out.push('[图片]'); break;
      case 'record': {
        // 转写成功就把文字塞进去（[语音(ja):こんにちは]），失败/超时退回 [语音]
        const said = transcribeVoice ? await transcribeRecordSegment(d, messageId) : '';
        out.push(said || '[语音]');
        break;
      }
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回复段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              // 引用里必须有消息 id：否则模型既看不到被引用的图，也没有 id 能去取，
              // 只能拿上下文里更早的图硬猜（实测会描述成另一张）。
              const quoted = String(info.text || '');
              const hasPic = /\[图片\]|\[表情|\[视频/.test(quoted);
              replyText = `[引用 ${parts.join('：')}｜引用消息id=${d.id}${hasPic ? '｜要这图/视频请调 qq_get_message_images，messageId 就用这个 id' : ''}]`;
            }
          } catch {}
        }
        out.push(replyText || `[引用消息｜引用消息id=${d.id}]`);
        break;
      }
      case 'json': out.push('[卡片消息]'); break;
      // markdown：SnowLuma 1.14.9 的线上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起还会带上 `data.text`。两个形状都读，这样将来升级 SnowLuma 运行时不会退化成
      // 字面量 `[markdown]` 被喂给模型。SDK 的 KnownMessageSegment 联合里没有 markdown，
      // 所以段类型是运行时多出来的 —— 这正是 default 分支原来会命中的情况。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[转发消息 id=${fid}]` : '[转发消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

/**
 * 媒体摘要（QQ 表情的 `summary`）会进入模型上下文、也会被拼进「[表情:…]」这类单行标注。
 * 压掉换行/控制字符并限长：否则一条群消息可以用摘要里的换行伪造出新的提示词段落。
 */
function sanitizeMediaSummary(value, max = 60) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return s ? truncateText(s, max) : '';
}

// 从 OneBot 消息段中提取图片/表情元数据（不下载字节，仅记录定位信息）。
// 供一代自动内联、二代按需工具、控制台/日志使用。
//
// 字段必须尽量保留：SnowLuma 收到的 QQ 表情包（收藏/市场表情）是 **image 段 +
// emoji_id/emoji_package_id/key/url**（实测：sub_type 可能是 0，靠 emoji_id 区分），
// 部分网关实现则用 mface 段。以前只留 file/url/subType/summary，emoji 字段被丢掉，
// 一旦 get_image 取不到（市场表情不在网关缓存里），就再也没有其它可用的兜底地址。
function extractMediaFromSegments(segments) {
  const media = [];
  for (const seg of segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    const emojiFields = {
      emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
      emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
      emojiKey: String(d.key ?? '')
    };
    if (seg.type === 'image') {
      // QQ 短视频/表情小视频实测会伪装成 image 段（file=xxx.mp4，url 带 orgfmt=t264）。
      // 提前识别成 video，否则它会走 acceptImageBuffer（只认 PNG/JPEG/GIF/WebP），
      // 结果永远是「获取失败」，模型根本拿不到画面。
      if (looksLikeVideo(d.file, d.url)) {
        media.push({
          kind: 'video',
          file: String(d.file ?? ''),
          url: String(d.url ?? ''),
          name: sanitizeMediaSummary(d.name ?? d.file ?? '')
        });
        continue;
      }
      media.push({
        kind: 'image',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        // 线上段落字段是 snake_case 的 `sub_type`（SnowLuma 运行时源码里就这么发）；
        // 而 SDK 的类型描述的是**内部元素**、拼作 `subType`。两个都读，别只认一个
        // —— 只读 camelCase 的话这里会永远是空串，而且不会有任何报错。
        subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'mface') {
      // 市场表情（mface）：没有 image 段可用，emoji_id/url 是唯一来源。
      media.push({
        kind: 'sticker',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        subType: '1',
        summary: sanitizeMediaSummary(d.summary),
        ...emojiFields
      });
    } else if (seg.type === 'video') {
      // 视频段：既可能带 http(s) url，也可能只有 file（后面用 OneBot HTTP 的 get_file 取）。
      media.push({
        kind: 'video',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        name: sanitizeMediaSummary(d.name ?? d.file ?? '')
      });
    } else if (seg.type === 'face') {
      media.push({
        kind: 'face',
        faceId: String(d.id ?? ''),
        url: String(d.url ?? ''),
        summary: sanitizeMediaSummary(d.summary)
      });
    }
  }
  return media;
}

function allowed(kind, id, cfg) {
  // OneBot 事件里的 id 可能是数字也可能是字符串（int64 序列化差异），统一转字符串比较。
  // 配置字段兼容单数（group/private）与复数（groups/privates）两种写法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

// 二代会话 key 规范化：只接受 group:正整数 / private:正整数，并去掉前导零，避免同一会话出现多个别名。
function canonicalV2Key(key) {
  const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `${m[1]}:${id}`;
}

// ── 执行期会话绑定（SELF_KEY）──────────────────────────────────────────────
//
// 问题：DSH 的 MCP 桥只传 name + arguments，协议里没有「这次调用来自哪个会话」的字段。
// 于是「带 key 的 QQ 工具」只能按**模型给的 key** 去解析会话令牌 —— 模型（或被注入的
// 群友文本）把 key 换成别的群号，就能读到那个群的会话状态。而 qq-tool-restrict 的
// 执行期守卫只看工具名、不看参数，拦不住。
//
// 修法：桥接在建 DSH 会话时**预分配**一个把 QQ 会话 key 编码进去的 sessionId
// （`qqb-<g|p>-<id>`）。DSH 的 Agent.id 就是 SessionId（dsh-agent-loop：
// `create(id, …)` 的注释写明 "shared agent/session identity"），因此 preset 里的
// `qq-tool-restrict` 守卫可以从 `exec.agent.id` 解回可信的「我是谁」，再与模型给的
// key 比对。这个值模型看不到也改不了（host-apiproxy：`payload.sessionId ?? session-<uuid>`）。
//
// 为什么带随机后缀：host-apiproxy 的 `session/create` 在**显式**传 sessionId 时会优先
// resume 已持久化的同 id 会话。固定 id 会带来两个真实故障：
//   · `/reset` 之后重建 → resume 旧会话，等于没重置；
//   · 换模式/换 preset 之后重建 → `assertPresetUnchanged` 抛 agent-preset-conflict。
// 每次重建都换一个后缀，语义就与原来的随机 id 完全一致，只是多了可解码的会话身份。
const BOUND_SESSION_ID_RE = /^qqb-[gp]-\d+(?:-[a-f0-9]{32})?$/;

/** 把 QQ 会话 key 编码成桥接预分配的 DSH sessionId；key 不合法时返回 ''。 */
function encodeSelfKey(key) {
  const canonical = canonicalV2Key(key);
  if (!canonical) return '';
  const [kind, id] = canonical.split(':');
  return `qqb-${kind === 'group' ? 'g' : 'p'}-${id}-${crypto.randomBytes(16).toString('hex')}`;
}

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  // 情绪库是模块加载时读/迁移的（那时 log() 还不能用：LOG_LINE_MAX 在 TDZ 里），
  // 所以迁移结果攒到这里才报，启动日志里能看见「搬了几个人的记仇分」。
  if (emotionMigrationNote > 0) {
    log('[情绪] 已从 attitude.json 迁移 ' + emotionMigrationNote + ' 个人的记仇分（老文件留着当备份）');
    emotionMigrationNote = 0;
  }
  if (emotionMigrationError) {
    log('⚠️ 迁移情绪名单写盘失败：' + emotionMigrationError);
    emotionMigrationError = '';
  }
  // 预热多语种转写服务：模型加载要 8~10 秒，等第一条语音来了才拉会明显卡顿
  try {
    const t = setTimeout(() => { try { warmupAsr(ROOT); } catch {} }, 6000);
    if (t.unref) t.unref();
  } catch {}
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  loadState();

  // ── 群聊黑话/网络用语学习（slang） ──────────────────────────────────────
  let slangEntries = [];
  // 读失败时（被占用 / 权限 / JSON 损坏）必须**暂停写入**：否则内存里的空数组
  // 会在下一次 saveSlangStore() 时覆盖掉磁盘上那份数据，学到的词条全丢。
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑话库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();
const catchupTimer = { id: /** @type {any} */ (null) };
const catchupRetryTimers = new Map();  // key -> 补看重试定时器（开窗那一刻会话正忙时用）  // 开窗补看：作息窗口打开那一刻的一次性定时器       // key -> [{sender,text,time}]：待学习消息窗口
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑话候选限频（内存态）
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）
  const turnNoticeTimes = new Map();    // key -> 最近一次固定失败通知，防止上游连续报错刷屏
  const slangResearchingIds = new Set(); // 正在研究中的候选 id，防止重复排队
  const learnerSessions = new Set();    // sessionId -> 学习会话（不映射 QQ，不发送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
  // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
  // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
  // 「只读不写」，并留下醒目日志（与 loadSlang 的 slangStoreWritable 同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  function saveStickerStoreSafe() {
    if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
  }

  // 从 SnowLuma OneBot 拉取 QQ 账号收藏表情（fetch_custom_face_detail），并合并进本地库。
  // ── 读接口的 HTTP 兜底：WS 挂了不等于网关挂了 ──────────────────────────────
  //
  // 为什么要有：`fetch_custom_face_detail` 原来只走 SnowLuma 的 WS action，于是
  // 「WS 正在重连」这段时间里表情库同步必然失败。日志实测 33 次同步里 16 次失败（≈48%），
  // 全是 `SnowLuma WebSocket closed before opening`；表现就是操作者说的
  // 「有时读群友的表情包会失败」——库里没有新收藏 ⇒ qq_get_sticker_image 直接报「找不到表情」。
  //
  // 而**同一个网关的 HTTP 口一直是可用的**（onebotSend 发消息、fetch_ptt_text 转写都直接用它）。
  // 读接口没有理由单点依赖 WS。这里只在 WS 失败时兜底，不改变正常路径的延迟。
  async function onebotHttpAction(action, params = {}, { timeoutMs = 15000 } = {}) {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params ?? {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
      throw new Error(`OneBot HTTP ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    return body;
  }

  // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      let response;
      let via = 'ws';
      try {
        response = await bot.request('fetch_custom_face_detail', { count });
        if (!response || response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
        }
      } catch (wsError) {
        // WS 失败 ⇒ 立刻用 HTTP 再问一次同一个 action（语义相同，token 可能不同但同一账号）。
        log(`[sticker] WS 同步不可用（${wsError?.message ?? wsError}），改走 OneBot HTTP 兜底`);
        response = await onebotHttpAction('fetch_custom_face_detail', { count });
        via = 'http';
      }
      // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
      }
      const fetched = response.data;
      stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${stickerEntries.length} 条，via ${via}）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false, via };
    } catch (error) {
      log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  // 返回给 AI 的表情列表（带本地认知）。
  async function listStickersForV2(query = '', count = 48, force = false) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    return formatStickerList(entries, query, count);
  }

  // 表情引用解析：先认 id/md5/URL，认不出再按备注名/标签兜底。
  // 为什么要有这一层（2026-10-26 实测）：模型 11:17 发表情时把备注名「无语」当 stickerId 传，
  // 老代码直接抛「找不到表情 无语」，看起来像表情库坏了，实际只是引用方式不对。
  // 兜底也失败时把候选「备注=id」列出来让它自己挑，而不是永远同一句报错。
  function resolveStickerEntry(entries, ref) {
    const byId = findSticker(entries, ref);
    if (byId) return byId;
    const byText = findStickerByText(entries, ref);
    if (byText.entry) return byText.entry;
    if (byText.candidates.length) {
      const list = byText.candidates.map((e) => `${e.desc || e.localNote || '(无备注)'}=${e.id}`).join('、');
      throw new Error(`找不到 id 为「${ref}」的表情；按备注名相近的有：${list}。请用其中某个 id 重试`);
    }
    throw new Error(`找不到表情 ${ref}，请先用 qq_list_stickers 获取有效 id`);
  }

  // 取单个表情的图片字节（多模态用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    try {
      return resolveStickerEntry(synced?.entries ?? stickerEntries, stickerId);
    } catch {
      // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
      const forced = await syncStickerLibrary(true);
      return resolveStickerEntry(forced?.entries ?? stickerEntries, stickerId);
    }
  }

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();
  const voiceDayCounter = new Map(); // key -> { day: 'YYYY-MM-DD', n: 次数 }

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = hasKnownTokenFragment(text);
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceCfg() {
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 15,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 120,
      maxPerDayGroup: Number(v.maxPerDayGroup) > 0 ? Number(v.maxPerDayGroup) : 60,
      maxPerDayPrivate: Number(v.maxPerDayPrivate) > 0 ? Number(v.maxPerDayPrivate) : 100,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  /**
   * 把「AI 给的语音引用」解析成可发送的本地绝对路径。
   *
   * 安全边界：**AI 只能从语音库目录里取文件**（防 prompt injection 拿任意本地文件当语音外发）。
   *
   * 历史坑（已修）：这里曾经在 `socialV2.voice.allowAbsolutePath: true` 时直接把 AI 给的
   * 绝对路径交给 resolveAudioSource 解析，于是「AI 传 C:\Users\x\Music\任意.mp3」
   * 就能把本机任意音频（< 20 MB）发到群里 —— 而 inspectAudio 对「没有音频流」或
   * ffprobe 不可用的情况是放行的，等于把开关变成了任意文件外发通道。
   * 现在即使开了这个开关，也要求绝对路径**必须落在语音库目录之内**；
   * 真要从库外发文件请走操作者通道（resolveVoicePathForOperator / CLI）。
   */
  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        // 只报目录名，不报绝对路径：这条消息会经 MCP 工具错误回给模型，
        // 而模型面对的是不可信的群聊内容（prompt injection 可能诱导它复述本机路径）。
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      // ⚠️ 安全关键：相对路径**只能**在语音库内解析。
      //
      // 不能直接丢给 resolveAudioSource —— 它会**先用 process.cwd() 解析相对路径**
      // （voice-core.js 的 cwd 分支），于是 AI 传 `..\..\某个\本机文件.mp3` 就能读库外文件，
      // 把 allowAbsolutePath=false 这个闸门整个绕过去（实测可复现）。
      // 相对路径一律先过 safeJoinLibrary（含 realpath 复核，挡 symlink 逃逸）。
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        // 允许省略扩展名：逐个补常见扩展名再在库内试一次（仍然不越出语音库）
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          // 库内没找到：检查是不是"想读库外文件"（这条错误要说清楚，避免误以为是名字写错）
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    // 模糊提示：只列库内文件（绝不回显库外路径）
    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    // 按 basename 去扩展名做近似匹配（只用于提示）
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  /**
   * 操作者通道（CLI）的路径解析：允许绝对路径（操作者本来就能读本机文件），
   * 相对路径先按「语音库」解析，再按当前工作目录解析 —— 这样两种直觉写法都成立。
   * base64/http 来源仍然禁止：语音应来自本地文件，别让 CLI 变成任意 URL 的外发口子。
   */
  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  /**
   * 语音发送限流：与文本发送分开计数，避免语音吃掉聊天额度（也避免聊天把语音额度耗光）。
   *
   * 只**检查**不占额度：额度在真正发出去之后才由 voiceBudgetCommit 记账 ——
   * 这样参数错、被审计拦截、网关失败都不会白白吃掉配额（否则连失败几次就被假 429 卡住）。
   */
  class VoiceRateLimitError extends Error {
    constructor(message) {
      super(message);
      this.statusCode = 429;
    }
  }

  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) {
      throw new VoiceRateLimitError(`语音发送频率超限（每分钟最多 ${cfgV.maxPerMinute} 条），请稍后再试`);
    }
    // 每日总上限：分钟/小时是「别刷屏」，天级是「别累计触发」。按会话分桶，跨天自动归零。
    const nowD = new Date();
    const dayKey = nowD.getFullYear() + '-' + (nowD.getMonth() + 1) + '-' + nowD.getDate();
    const dayRec = voiceDayCounter.get(scopeKey);
    const usedToday = dayRec && dayRec.day === dayKey ? dayRec.n : 0;
    const isGroupKey = String(scopeKey).startsWith('group:');
    const capBase = isGroupKey
      ? (Number(cfgV.maxPerDayGroup) > 0 ? Number(cfgV.maxPerDayGroup) : 60)
      : (Number(cfgV.maxPerDayPrivate) > 0 ? Number(cfgV.maxPerDayPrivate) : 100);
    const nightQuiet = nowD.getHours() >= 23 || nowD.getHours() < 8;
    const dayCap = Math.max(1, Math.floor(capBase * (nightQuiet ? 0.5 : 1)));
    if (usedToday + 1 > dayCap) {
      throw new Error(`语音今日额度用完了（今天最多 ${dayCap} 条${nightQuiet ? '，夜间减半' : ''}），明天再来`);
    }
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {
      throw new VoiceRateLimitError(`语音发送频率超限（每小时最多 ${cfgV.maxPerHour} 条），请稍后再试`);
    }
  }

  /** 语音真正发出后记账（顺带裁掉超过 1 小时的旧时间戳，避免数组无界增长）。 */
  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
    const d = new Date(at);
    const dk = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    const rec = voiceDayCounter.get(scopeKey);
    voiceDayCounter.set(scopeKey, rec && rec.day === dk ? { day: dk, n: rec.n + 1 } : { day: dk, n: 1 });
  }

  /**
   * 底层发送：把音频作为 record 段交给 SnowLuma。
   * guard=true（agent 通道）时，发送前必须通过 captureSendGuard —— 会话/模式/白名单任一变
   * 就放弃发送；guard=false（操作者通道）时不套会话闸门（操作者可能不在任何会话里）。
   *
   * audio 可传音量设置 { volume, normalize, loudness }：SnowLuma 的 record 段没有增益字段，
   * 所以音量必须在本地用 ffmpeg 调好再发（临时文件发完即删）。
   */
  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null } = {}) {
    const assertSendAllowed = guard ? captureSendGuard(key, { ai: true }) : null;
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds });
    } catch (error) {
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);

    // 音量处理（默认原样 → 不产生临时文件）
    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath
      });
    } catch (error) {
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;

    const [kind, id] = key.split(':');
    const recordSegment = { type: 'record', data: { file: sendPath } };
    let resolveSend;
    let rejectSend;
    const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    // 必须是**局部**声明：模块级 `sendChain` 已由 #83 换成按会话 Map，漏写 let 会在
    // ESM 严格模式下直接 ReferenceError（测试 VM 之前是非严格模式，隐式全局把这个问题盖住了）。
    let sendChain = sendChainFor(key).then(async () => {
      try {
        if (assertSendAllowed) assertSendAllowed();
        // 语音条比图片大、要过一次 SILK 转码，给 60s 预算（与文本/图片共用**同一会话**的
        // 发送链，所以这条语音发完之前，本会话后面的文本会自然排队，不会插队到语音前面）。
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const params = kind === 'private'
          ? { user_id: Number(id), message: [recordSegment] }
          : { group_id: Number(id), message: [recordSegment] };
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(60000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        resolveSend(body.data);
      } catch (error) {
        rejectSend(error);
      }
    });
    // 立刻登记链尾（而不是等发送完成）：否则这条语音在飞的时候，同会话的文本会以为没有在跑的链、
    // 插到语音前面去 —— 「先文字后语音/表情」的顺序就是这样丢的。
    rememberSendChain(key, sendChain);
    try {
      const data = await sendPromise;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        // 音量处理信息：mode='original' 表示没动过（没产生临时文件）
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode
      };
    } finally {
      // 音量处理产物是一次性的：发完（或失败）就删，别把 temp 撑大
      cleanupTemp(sendPath, processed.converted);
    }
  }

  /** 把「我发了条语音」写进二代会话的 recentMessages，让 AI 自己知道刚发过什么。 */
  function recordVoiceSentV2(key, sent, label) {
    const st = getSocialV2State(key);
    const display = label || `[语音 ${sent.detail}]`;
    recordOutboundMessageId(key, sent.messageId, { kind: 'voice', preview: display });
    const entry = {
      messageId: sent.messageId ? String(sent.messageId) : null,
      sender: '我',
      text: truncateText(display, 200),
      plain: truncateText(display, 200),
      quoteTargetIsSelf: false,
      isOwner: false,
      ownerLabel: '',
      isSelf: true,
      at: Date.now()
    };
    st.recentMessages.push(entry);
    if (st.recentMessages.length > 200) st.recentMessages = st.recentMessages.slice(-200);
    st.lastAiReplyAt = entry.at;
    st.lastActionAt = entry.at;
    st.wakeConfig.noActionCount = 0;
    saveSocialV2State();
  }

  /**
   * 发完语音后的**落地验证**：把这条消息从网关读回来，确认它真的带着 record 段。
   *
   * 为什么不用 fetch_ptt_text 做这件事：那个动作依赖 QQ 侧的语音转写结果，
   * 而**自己发出去的**语音根本不会产生转写（实测 retcode=100「消息中不包含语音」）。
   * 想让 AI 确认「语音真的发出去了」，唯一可靠的证据是 get_msg 回读到的 record 段。
   * 返回 { confirmed, file, duration } 或 null（读不回来不影响"已发送"这个事实）。
   */
  async function verifyVoiceMessageSent(messageId) {
    if (!messageId) return null;
    try {
      const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const res = await fetch(`${httpUrl}/get_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
        },
        body: JSON.stringify({ message_id: Number(messageId) }),
        signal: AbortSignal.timeout(30000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) return null;
      const segments = Array.isArray(body.data?.message) ? body.data.message : [];
      const record = segments.find((s) => s?.type === 'record');
      if (!record) return null;
      // 注意：只回报「确认成功 + 时长」，**不回传 file/url**。
      // 私聊消息里 get_msg 会把源文件路径塞进 url（如 D:\...\audio\xxx.mp3），
      // 回给 AI 就等于把本机路径写进模型上下文（也会被敏感信息审计拦）。
      return {
        confirmed: true,
        duration: record.data?.duration != null ? Number(record.data.duration) : null
      };
    } catch (error) {
      log(`[voice] 发送后回读校验失败（不影响已发送）：${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * AI 通道入口：解析引用 → 限流 → 发送 → 记账 → 回读校验。
   * 返回 { messageId, detail, verified, readback }。
   */
  // ── TTS：现场合成一句话再当语音发出去（Windows 内置中文语音，离线，不联网） ──
  // 为什么放在桥接：语音文件必须落在语音库之内才允许外发，合成输出直接写进 audio/tts/
  // 就天然满足这条约束；MCP 侧只传文本，不碰任何路径。
  function ttsCfg() {
    // 坑（已修）：voiceCfg() 不返回 tts 字段（它只回语音发送相关项），
    // 原来从这里取 t = v.tts 永远是 undefined → engine/voice 全落默认值，
    // 配了 edge 也在跑 SAPI，表现就是「换不了声音」。必须直接读 cfg。
    const t = (cfg.socialV2?.voice?.tts) || {};
    return {
      enabled: t.enabled !== false,
      script: t.script || 'scripts/tts-winrt.ps1',
      voiceMatch: t.voiceMatch || 'zh-CN',
      rate: Number(t.rate) || 1,
      volume: Number(t.volume) || 100,
      maxChars: Number(t.maxChars) || 200,
      keep: Number(t.keep) || 60,
      // 引擎：sapi = Windows 内置语音（老、人机感重）；edge = 微软在线神经音色（自然，需联网）
      engine: String(t.engine || 'sapi'),
      voice: String(t.voice || 'zh-CN-XiaoyiNeural'),
      edgeRate: String(t.edgeRate || '+3%'),
      pitch: String(t.pitch || '+8Hz'),
      python: String(t.pythonPath || 'F:/tts/venv/Scripts/python.exe'),
      // 声音克隆：本地 GPT-SoVITS api_v2（零样本，几秒参考音就能仿嗓子）
      cloneUrl: String(t.cloneUrl || 'http://127.0.0.1:9880/tts'),
      cloneRef: String(t.cloneRef || ''),
      clonePrompt: String(t.clonePrompt || ''),
      clonePromptLang: String(t.clonePromptLang || 'zh'),
      cloneTextLang: String(t.cloneTextLang || 'zh'),
      cloneTimeoutMs: Number(t.cloneTimeoutMs) || 180000,
      cloneFallback: t.cloneFallback !== false,
      // 克隆调参：不传这些 api_v2 就走默认 top_k=15 / temperature=1，采样太抖、音色细节被抹平
      cloneTopK: Number(t.cloneTopK) || 10,
      cloneTopP: t.cloneTopP === undefined ? 0.9 : Number(t.cloneTopP),
      cloneTemperature: t.cloneTemperature === undefined ? 0.85 : Number(t.cloneTemperature),
      cloneSpeed: Number(t.cloneSpeed) || 1,
      cloneRepPenalty: Number(t.cloneRepPenalty) || 1.35,
      cloneTextSplit: String(t.cloneTextSplit || 'cut5'),
      // 语气模板：asmr_learn 学出来的 style id。填了就拿它的语速/采样参数去念，
      // 相当于「用这条 ASMR 音轨的呼吸节奏说话」。留空 = 只用内置情绪规则。
      cloneStyle: String(t.cloneStyle || '')
    };
  }

  // 语种判定：GPT-SoVITS 的 text_lang 必须和文本语种一致，否则前端 G2P 会拿中文
  // 音素表去念假名，出来的是「用拼音念日语」的鬼东西。这里按字符集硬判。
  function detectSpeechLang(s) {
    const t = String(s || '');
    const kana = (t.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
    const han = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (t.match(/[A-Za-z]/g) || []).length;
    const total = kana + han + latin;
    if (!total) return '';
    if (kana >= 2 && kana / total >= 0.15) return 'ja';
    if (latin / total >= 0.6) return 'en';
    if (han >= 1) return 'zh';
    return '';
  }

  // 谁说过的最后一句话：语音不知道回复对象时，按这个人算声音。
  // 语音合成那一层只有 convKey，没有「这句念给谁听」；两处标记法调用（onebotSend）和
  // /api/socialV2/send-voice 各自尽力给 target，给不出来就退回「刚说话那个人」。
  const lastSpeakerV2 = new Map();
  // convKey::messageId → 发言人。引用回复时能把「回的是谁」翻出来（只留最近 400 条）。
  const msgSenderV2 = new Map();

  function noteInboundSenderV2(convKey, messageId, userId) {
    try {
      if (!convKey || !userId) return;
      lastSpeakerV2.set(convKey, String(userId));
      const mid = String(messageId ?? '').trim();
      if (!mid) return;
      msgSenderV2.set(convKey + '::' + mid, { userId: String(userId), at: Date.now() });
      while (msgSenderV2.size > 400) {
        const oldest = msgSenderV2.keys().next().value;
        if (oldest === undefined) break;
        msgSenderV2.delete(oldest);
      }
    } catch { /* 记不下来不影响发消息 */ }
  }

  /** 这句语音是念给谁听的：@ 的人优先，其次引用那条的发言人，最后退回刚说话的人。 */
  function resolveVoiceTargetV2(convKey, opts = {}) {
    try {
      if (!convKey) return '';
      const at = String(opts?.atUserId ?? '').trim();
      if (/^\d+$/.test(at)) return at;
      const rid = String(opts?.replyToMessageId ?? '').trim();
      if (rid) {
        const hit = msgSenderV2.get(convKey + '::' + rid);
        if (hit?.userId) return hit.userId;
      }
      return lastSpeakerV2.get(convKey) || '';
    } catch { return ''; }
  }

  /** 语音情绪偏置：同一个 convKey 此刻什么心情，念这句话就该跟着变。关了情绪/没会话上下文返回 null。
   *  opts.targetUserId = 这句念给谁听：给了就按那个人算（他对她欠多少、在不在她心尖上），
   *  没给就退回整场空气的记仇热度。 */
  function emotionVoiceBiasV2(convKey, opts = {}) {
    try {
      if (!convKey) return null;
      const eCfg = emotionCfgOf(cfg);
      if (!eCfg.enabled) return null;
      const now = Date.now();
      const target = String(opts?.targetUserId ?? '').trim();
      // 心情管这一阵的语气；记仇/好感管「对面这个人值不值得给好脸」——两个时间尺度都压进同一份偏置
      const heat = target
        ? personHeatOf(emotionStore, convKey, target, eCfg, now)
        : grudgeHeatOf(emotionStore, convKey, eCfg, now);
      const warmth = target ? personWarmthOf(emotionStore, convKey, target, eCfg, now) : 0;
      // 膈应：没到记仇的程度，但这个人让她提不起劲——声音凉一档，别等他再骂一句才降
      const chill = target ? personChillOf(emotionStore, convKey, target, eCfg, now) : 0;
      const bias = voiceToneParams(snapshotOf(emotionStore, convKey, eCfg, now), eCfg, { grudgeHeat: heat, warmth, chill });
      bias.targetUserId = target || null;
      return bias;
    } catch {
      return null;
    }
  }

  async function synthesizeVoiceForV2(text, opts = {}) {
    const tc = ttsCfg();
    if (!tc.enabled) throw new Error('语音合成已关闭（socialV2.voice.tts.enabled=false）');
    const plain = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain) throw new Error('text 不能为空');
    if (plain.length > tc.maxChars) throw new Error('语音文本最多 ' + tc.maxChars + ' 字（现在 ' + plain.length + ' 字），说话要短');
    const libDir = path.resolve(ROOT, voiceCfg().dir);
    const outDir = path.join(libDir, 'tts');
    fs.mkdirSync(outDir, { recursive: true });
    // 用哪国语言念：配置写成 auto（或留空且文本明显是日语）就现场判
    const autoLang = detectSpeechLang(plain);
    const textLang = (tc.cloneTextLang === 'auto' || (autoLang === 'ja' && tc.cloneTextLang === 'zh'))
      ? (autoLang || 'zh')
      : tc.cloneTextLang;
    // 心情偏置：同一句话，高兴和生气该念得不一样 —— 纯关键词规则永远到不了这一层。
    // 只有调用方给了会话 key 才生效（群聊/私聊都能给），否则完全退回老行为。
    const targetUserId = opts?.targetUserId || (opts?.convKey ? resolveVoiceTargetV2(opts.convKey, opts) : '');
    const moodBias = opts?.convKey ? emotionVoiceBiasV2(opts.convKey, { targetUserId }) : null;
    // 调参也算进缓存指纹，否则改了参数还命中旧的合成结果
    const stamp = crypto.createHash('sha1').update(plain + '|' + textLang + '|' + tc.engine + '|' + tc.voice + '|' + tc.edgeRate + '|' + tc.pitch + '|' + tc.voiceMatch + '|' + tc.rate + '|' + tc.volume + '|' + tc.cloneRef + '|' + tc.cloneTopK + '|' + tc.cloneTopP + '|' + tc.cloneTemperature + '|' + tc.cloneSpeed + '|' + tc.cloneRepPenalty + '|' + tc.clonePrompt + '|' + tc.cloneStyle + '|' + (moodBias ? moodBias.mode + ':' + moodBias.band + '@' + (moodBias.grudgeHeat || 0) + '/' + (moodBias.warmth || 0) + '/' + (moodBias.chill || 0) + '/' + (moodBias.targetUserId || '-') : '-')).digest('hex').slice(0, 16);
    const ext = tc.engine === 'clone' ? '.wav' : '.mp3';
    let rel = 'tts/' + stamp + ext;
    let outPath = path.join(outDir, stamp + ext);
    try { const st0 = fs.statSync(outPath); if (st0.size > 2000) return { path: outPath, rel: rel, cached: true }; } catch {}
    if (tc.engine === 'clone') {
      const refAbs = path.resolve(ROOT, tc.cloneRef);
      if (!tc.cloneRef || !fs.existsSync(refAbs)) throw new Error('克隆引擎缺少参考音：socialV2.voice.tts.cloneRef=' + tc.cloneRef);
      // 参考音同目录放 ref.txt（参考音说的原话）就不用再在配置里手写 prompt_text
      if (!tc.clonePrompt) { try { const t0 = fs.readFileSync(path.join(path.dirname(refAbs), 'ref.txt'), 'utf8').trim(); if (t0) tc.clonePrompt = t0; } catch {} }
      try {
        // 同目录 aux1.wav / aux2.wav 自动当附加参考音：GPT-SoVITS 最多吃 3 段，
        // 同一个人不同语气喂进去，音色比单段稳得多，这两段配额以前一直空着。
        const auxList = [];
        try {
          const refDir = path.dirname(refAbs);
          for (const an of ['aux1.wav', 'aux2.wav', 'aux3.wav']) {
            const ap = path.join(refDir, an);
            if (fs.existsSync(ap) && fs.statSync(ap).size > 10000) auxList.push(ap);
            if (auxList.length >= 2) break;
          }
        } catch {}
        // 情绪语音：GPT-SoVITS 没有情感向量，情绪只能从「参考音 + 语速 + 采样温度 + 断句粒度」挤出来。
        // 同一句话每次念得一模一样最像机器人，所以再叠一层 ±2.5% 的随机抖动。
        let styleParams = null;
        if (tc.cloneStyle) {
          try {
            const st = getStyle(ROOT, tc.cloneStyle);
            if (st && st.params) styleParams = st.params;
          } catch {}
        }
        const voiceEmotionParams = (t, c) => {
          const s = String(t || '');
          const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
          let speed = 1.06, temp = 0.9, topK = 15, rep = 1.25;
          if (/(呜|嘛|啦|呀|好不好|抱抱|亲亲|人家|哼唧|求你)/.test(s)) { speed = 0.97; temp = 0.99; topK = 18; rep = 1.18; }
          else if (/(哈哈|嘿嘿|太好了|好耶|开心|爽|哇|真的假的|！！)/.test(s)) { speed = 1.12; temp = 1.0; topK = 20; rep = 1.2; }
          else if (/(哼|讨厌|烦|滚|别碰|谁让你|气死|过分|闭嘴|就不)/.test(s)) { speed = 1.15; temp = 0.93; topK = 12; rep = 1.15; }
          else if (/(困|睡觉了|累|哈欠|懒得|晚安|唔)/.test(s)) { speed = 0.93; temp = 0.82; topK = 10; rep = 1.3; }
          // 日语语气词/撒娇/喘腔：假名尾音多、句末带 よ/ね/の/て、或带拖长音「ー」「…」
          // 这类句子要慢、要黏、采样要散一点，不然念出来像新闻播报
          if (/[ぁ-んァ-ヶ]/.test(s)) {
            if (/(ね|よ|の|て|って|かな|もん|だめ|やだ|いや|すご|きもち|気持ち|はぁ|んっ|あっ|ふー|ちゅ|ぺろ)/.test(s)) { speed = 0.9; temp = 1.02; topK = 18; rep = 1.15; }
            if (/[っー…〜]{2,}|[ぁぃぅぇぉ]{2,}/.test(s)) { speed = 0.84; temp = 1.06; topK = 20; rep = 1.1; }
          }
          if (s.length <= 12) speed *= 0.97; else if (s.length > 60) speed *= 1.03;
          // 学来的语气模板：直接把这条 ASMR 音轨测出来的语速/采样参数搬过来，
          // 它量的是「这人在这种场合怎么呼吸、怎么拖尾音」，比关键词规则准得多。
          if (styleParams) {
            speed = Number(styleParams.speed) || speed;
            temp = Number(styleParams.temperature) || temp;
            topK = Number(styleParams.topK) || topK;
            rep = Number(styleParams.rep) || rep;
          }
          // 日语在 GPT-SoVITS 上天生偏慢（音素多、每字一拍），不补偿就像慢放
          if (japanese) speed *= 1.2;
          // 心情压在最外一层：关键词判断的是「这句话本身像什么语气」，
          // 心情判断的是「她现在是什么状态」；两件事叠起来才像同一个人在不同时候说话。
          if (moodBias) {
            speed *= 1 + moodBias.speed;
            temp += moodBias.temperature;
            topK += moodBias.topK;
            rep += moodBias.rep;
          }
          speed = clamp(speed * (1 + (Math.random() - 0.5) * 0.05), 0.88, 1.45);
          temp = clamp(temp + (Math.random() - 0.5) * 0.08, 0.6, 1.1);
          // 断句：短句整段一口气合成最像人；长句才四句一批，免得气息跑丢
          const split = (styleParams && styleParams.split) || (s.length <= 70 ? 'cut0' : 'cut1');
          return {
            speed_factor: Number(speed.toFixed(3)),
            temperature: Number(temp.toFixed(3)),
            top_k: Math.round(clamp(topK, 5, 30)),
            top_p: clamp(Number(c && c.cloneTopP) || 0.95, 0.5, 1),
            repetition_penalty: Number(clamp(rep, 1, 1.5).toFixed(2)),
            text_split_method: split
          };
        };
        const japanese = textLang === 'ja';
        const ev = voiceEmotionParams(plain, tc);
        if (moodBias) log('[语音] 情绪 ' + moodBias.mode + '/' + moodBias.band + '｜听者 ' + (moodBias.targetUserId || '未知') + '｜记仇 ' + moodBias.grudgeHeat + ' 亲热 ' + moodBias.warmth + ' 膈应 ' + moodBias.chill + '｜speed ' + ev.speed_factor + ' temp ' + ev.temperature + ' topK ' + ev.top_k + ' rep ' + ev.repetition_penalty);
        const cloneBody = {
          text: plain,
          text_lang: textLang,
          ref_audio_path: refAbs,
          prompt_text: tc.clonePrompt,
          prompt_lang: tc.clonePromptLang,
          // 不传这些，api_v2 就走 top_k=15 / temperature=1，采样抖、音色细节被抹平
          top_k: ev.top_k,
          top_p: ev.top_p,
          temperature: ev.temperature,
          speed_factor: ev.speed_factor,
          repetition_penalty: ev.repetition_penalty,
          media_type: 'wav',
          text_split_method: ev.text_split_method,
          streaming_mode: false
        };
        if (auxList.length) cloneBody.aux_ref_audio_paths = auxList;
        const resp = await fetch(tc.cloneUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(cloneBody),
          signal: AbortSignal.timeout(tc.cloneTimeoutMs)
        });
        if (!resp.ok) { const t = await resp.text().catch(function () { return ''; }); throw new Error('HTTP ' + resp.status + ' ' + String(t).slice(0, 200)); }
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 2000) throw new Error('合成结果过小（' + buf.length + ' 字节）');
        fs.writeFileSync(outPath, buf);
        try {
          const oldsC = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.wav'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
          for (const o of oldsC.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
        } catch {}
        log('[tts] 克隆语音 ' + rel + '（' + plain.length + ' 字，参考 ' + path.basename(refAbs) + '，语速 ' + ev.speed_factor + ' 温度 ' + ev.temperature + ' 断句 ' + ev.text_split_method + '）');
        return { path: outPath, rel: rel, cached: false };
      } catch (e) {
        if (!tc.cloneFallback) throw e;
        log('[tts] 克隆失败，回退 edge：' + (e && e.message ? e.message : e));
        tc.engine = 'edge';
        const stamp2 = crypto.createHash('sha1').update(plain + '|edge|' + tc.voice + '|' + tc.edgeRate + '|' + tc.pitch).digest('hex').slice(0, 16);
        rel = 'tts/' + stamp2 + '.mp3';
        outPath = path.join(outDir, stamp2 + '.mp3');
      }
    }

    if (tc.engine === 'edge') {
      const pyPath = tc.python;
      if (!fs.existsSync(pyPath)) throw new Error('找不到 edge-tts 用的 Python：' + pyPath + '（装法：python -m pip install edge-tts）');
      await new Promise(function (resolve, reject) {
        const ps = spawn(pyPath, ['-m', 'edge_tts', '--voice', tc.voice, '--rate', tc.edgeRate, '--pitch', tc.pitch, '--text', plain, '--write-media', outPath], { windowsHide: true });
        let out = '';
        let err = '';
        ps.stdout.on('data', function (d) { out += d; });
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) {
          if (code === 0) resolve(out);
          else reject(new Error('edge-tts 退出码 ' + code + '：' + String(err || out).slice(0, 300)));
        });
      });
      const stE = fs.statSync(outPath);
      if (!stE.size || stE.size < 1000) throw new Error('edge-tts 合成结果为空（检查网络是否能连微软 TTS）');
      try {
        const oldsE = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.mp3'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
        for (const o of oldsE.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
      } catch {}
      log('[tts] 合成语音 ' + rel + '（' + plain.length + ' 字，' + tc.voice + '）');
      return { path: outPath, rel: rel, cached: false };
    }

    const txtPath = path.join(outDir, stamp + '.txt');
    fs.writeFileSync(txtPath, plain, 'utf8');
    const scriptPath = path.resolve(ROOT, tc.script);
    if (!fs.existsSync(scriptPath)) throw new Error('找不到合成脚本 ' + tc.script);
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-TextFile', txtPath, '-Out', outPath, '-VoiceMatch', tc.voiceMatch, '-Rate', String(tc.rate), '-Volume', String(tc.volume)];
    const ff = voiceCfg().ffmpegPath;
    if (ff) args.push('-Ffmpeg', ff);
    await new Promise(function (resolve, reject) {
      const ps = spawn('powershell.exe', args, { windowsHide: true });
      let out = '';
      let err = '';
      ps.stdout.on('data', function (d) { out += d; });
      ps.stderr.on('data', function (d) { err += d; });
      ps.on('error', reject);
      ps.on('close', function (code) {
        if (code === 0) resolve(out);
        else reject(new Error('合成脚本退出码 ' + code + '：' + String(err || out).slice(0, 300)));
      });
    });
    try { fs.unlinkSync(txtPath); } catch {}
    const st = fs.statSync(outPath);
    if (!st.size || st.size < 1000) throw new Error('合成结果为空，检查 Windows 中文语音是否安装');
    try {
      const olds = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.mp3'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
      for (const o of olds.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
    } catch {}
    log('[tts] 合成语音 ' + rel + '（' + plain.length + ' 字）');
    return { path: outPath, rel: rel, cached: false };
  }

  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null, skipBudget = false } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    if (!skipBudget) voiceBudgetCheck(key, vc);
    const sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio });
    if (!skipBudget) voiceBudgetCommit(key);
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId) {
      try {
        const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify({ message_id: String(sent.messageId) }),
          signal: AbortSignal.timeout(30000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.status === 'ok' && body.retcode === 0) readbackText = body.data?.text ?? '';
      } catch (error) {
        log(`[voice] 语音转写回读失败（不影响已发送）：${error?.message ?? error}`);
      }
    }
    // 默认做「回读到 record 段」的落地校验；转写按需（自己发的语音通常没有转写）。
    const wantVerify = verify === true || (verify !== false && vc.autoReadback);
    const verification = wantVerify ? await verifyVoiceMessageSent(sent.messageId) : null;
    return { ...sent, key, file: resolved.path, via: resolved.via, verification, readback: readbackText };
  }

  // 发送一个收藏表情（按 emoji_id/url/md5 解析，发图片段）。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = resolveStickerEntry(synced?.entries ?? stickerEntries, stickerRef);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const [kind, id] = key.split(':');
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常识：一条消息只能是一张表情，不能在同一气泡里附带文字说明。
    // 想说的话请用 qq_send_message / qq_reply 作为单独气泡发送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
    let image;
    try {
      image = await safeFetchBuffer(url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
    } catch (error) {
      // 别一失败就甩给「网络异常」：把真实原因带上（超大小上限 / HTTP 状态 / DNS 拦截等），
      // 模型和群里的人才知道该重发一张小图、还是链路真的不通。
      throw new Error(`表情 ${entry.id} 的图片下载失败：${error?.message ?? error}`);
    }
    segments.push({ type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    // 与文本发送共用**同一会话**的发送链，保证“先文字后表情”的真人顺序不被并发工具调用打乱。
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    // 同语音：必须局部声明，否则严格模式下 ReferenceError（见上方注释）。
    let sendChain = sendChainFor(key).then(async () => {
      try {
        // 真人发表情前通常会有短暂停顿，避免“文字刚发完表情立刻跟上”的机械感。
        await sleep(randInt(800, 2000));
        assertSendAllowed();
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    });
    rememberSendChain(key, sendChain);
    const data = await sendResult;
    // 更新本地使用统计
    const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return { entry: stickerForScope(updated.entry, key), messageId: data?.message_id ?? null };
  }

  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage, currentKey = '') {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    // 备注归属到写它的那个会话：备注内容常带群号/人名/话题，不该出现在别的会话的提示词里。
    // 控制台（无会话上下文）写下的备注保持全局。
    if (currentKey) {
      const scope = canonicalV2Key(currentKey);
      // key 不合法时保持原归属；退回 'global' 等于把私有备注广播给所有会话（fail-open）。
      if (scope) patch.noteScope = scope;
    }
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
  async function collectStickerV2(key, messageRef, remark) {
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const st = getSocialV2State(key);
    const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
    if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
    if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
    const media = mediaList[0];
    let file = '';
    if (media?.kind === 'image') {
      // 优先取图片字节转 base64，避免 SnowLuma 直接下载聊天图片 URL 失败（带签名/防盗链）。
      // 严禁把消息里的原始 media.url / media.file 直接交给 OneBot 去下载：那会绕过 SSRF/本地文件防护。
      const img = await fetchOneBotImage(media);
      if (img?.buffer) {
        file = 'base64://' + img.buffer.toString('base64');
      } else {
        throw new Error('无法安全获取该图片字节，已拒绝收藏');
      }
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media);
      if (face?.buffer) file = 'base64://' + face.buffer.toString('base64');
    }
    if (!file) throw new Error('无法获取该表情的图片源');
    assertSendAllowed();
    const addRes = await bot.request('add_custom_face', { file });
    if (!addRes || addRes.status !== 'ok' || addRes.retcode !== 0) {
      throw new Error(`add_custom_face 失败: ${addRes?.wording || addRes?.retcode || 'unknown'}`);
    }
    const emojiId = String(addRes.data?.emoji_id || '');
    if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
    if (cleanRemark) {
      assertSendAllowed();
      const modRes = await bot.request('modify_custom_face', { emoji_id: emojiId, desc: cleanRemark });
      if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
        log(`[sticker] 收藏成功但备注失败 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
      }
    }
    // 强制刷新本地库，让刚收藏的表情立即可用。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, emojiId);
    return { emojiId, entry: stickerForScope(entry, key), remark: cleanRemark };
  }

  function saveSlangStore() {
    if (!slangStoreWritable) {
      log('⚠️ 黑话库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, slangEntries);
      if (result?.dropped > 0) {
        slangEntries = result.entries;
        log(`黑话库超过 ${SLANG_MAX_ENTRIES} 条上限，已按「已确认优先」丢弃 ${result.dropped} 条最不活跃的词条`);
      }
    } catch (error) { log('保存黑话库失败:', error?.message ?? error); }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  // DSH 侧会话可能被删/被归档/被重启清掉，而桥接只按 preset 复用旧的 sessionId →
  // 之后每一次提取/研究都会被 session/not-found 拒掉、候选永远不再新增（表现就是「黑话窗口死了」）。
  // 复用前先探活，不在了就把旧记录丢掉重开。
  async function slangSessionAlive(sessionId) {
    if (!sessionId) return false;
    try {
      const list = unwrap(await api.sessions.list({}), 'session.list');
      const items = Array.isArray(list?.items) ? list.items : [];
      return items.some((it) => it && String(it.sessionId) === String(sessionId));
    } catch {
      return true; // 探测本身失败就当它还活着，别误伤
    }
  }

  async function ensureSlangLearnerSession(scope = 'global') {
    const learnerScope = normalizeSlangScope(scope);
    const preset = resolvePresetName(cfg.slang?.learnerPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('黑话学习缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 旧记录没有 preset 元数据，无法证明其权限，必须重新创建。
    if (saved?.preset !== preset || saved?.scope !== learnerScope) {
      const oldId = slangLearnerSessionId || saved?.sessionId;
      invalidateSlangLearnerSession();
      if (oldId) {
        if (!learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) api.events.forget?.(String(oldId));
        stopRetiredSessionWork(String(oldId), 'slang');
      }
    }
    if (slangLearnerSessionId && !(await slangSessionAlive(slangLearnerSessionId))) {
      log(`黑话学习会话已不存在（${slangLearnerSessionId}），丢弃旧记录准备重建`);
      invalidateSlangLearnerSession();
    }
    if (slangLearnerSessionId) {
      learnerSessions.add(slangLearnerSessionId);
      api.events.follow(slangLearnerSessionId);
      return slangLearnerSessionId;
    }
    if (saved?.sessionId && saved.preset === preset && saved.scope === learnerScope) {
      const savedId = String(saved.sessionId);
      if (await slangSessionAlive(savedId)) {
        slangLearnerSessionId = savedId;
        learnerSessions.add(slangLearnerSessionId);
        api.events.follow(slangLearnerSessionId);
        await ensureChatModel(slangLearnerSessionId);
        return slangLearnerSessionId;
      }
      log(`黑话学习会话已不存在（${savedId}），丢弃旧记录准备重建`);
      invalidateSlangLearnerSession();
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑话学习';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    slangLearnerSessionId = value.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    api.events.follow(slangLearnerSessionId);
    await ensureChatModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: slangLearnerSessionId, preset, scope: learnerScope });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任务仍在使用旧会话，先保留 learnerSessions 以便事件继续被消费；
    // 没有等待/收集中的旧会话才从集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
      api.events.forget?.(oldId);
      modelAppliedSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    // 作息窗口：黑话提取也是一次真实 DSH 回合（learner 会话跑模型），窗口外同样要挡住，
    // 否则“睡觉”期间每攒够 10 条消息就有一次隐藏的 token 消耗。
    const slangWindow = activeWindowState(cfg);
    if (!slangWindow.active) {
      log(`[作息] 跳过黑话提取 ${key}：当前不在活跃时段 ${slangWindow.label}`);
      return;
    }
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(key);
    } catch (error) {
      log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        const why = `${accepted.result.error.code}: ${accepted.result.error.message}`;
        log(`黑话提取被拒 (${key}): ${why}`);
        // 被拒是「返回错误」而不是抛异常，原来的 catch 里的失效逻辑永远走不到 → 死循环卡在旧会话。
        if (/session\/not-found|not.?found|404/i.test(why)) {
          invalidateSlangLearnerSession();
          log('黑话学习会话已失效：已清掉旧记录，下轮自动重建');
        }
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑话提取：${key} 未发现候选`);
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const seenContents = new Set();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1, scope: canonicalV2Key(key) || 'global' });
        if (result.created) added += 1; else updated += 1;
        if (result.entry && result.entry.status === SLANG_STATUS.CANDIDATE && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      const win = slangWindows.get(key) ?? [];
      slangWindows.set(key, win.slice(messages.length));
      saveSlangStore();
      log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条`);
      if (researchCandidates.length && cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log(`黑话提取失败 (${key}):`, error?.message ?? error);
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    // 作息窗口：黑话研究要联网搜索 + 跑 learner 回合，窗口外一律不烧。
    if (!activeWindowState(cfg).active) {
      log('[作息] 跳过黑话研究：当前不在活跃时段');
      return;
    }
    // Keep evidence and model history inside one conversation boundary, even when
    // the console requests research for candidates from several conversations.
    const batches = new Map();
    for (const entry of candidates) {
      if (!entry) continue;
      const scope = normalizeSlangScope(entry.scope);
      if (!batches.has(scope)) batches.set(scope, []);
      batches.get(scope).push(entry);
    }
    if (batches.size > 1) {
      for (const batch of batches.values()) await runSlangResearch(batch);
      return;
    }
    // 过滤掉已经在研究队列里的候选，避免同一批被重复排队研究。
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(targets[0].scope);
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        const why = `${accepted.result.error.code}: ${accepted.result.error.message}`;
        log(`黑话研究被拒: ${why}`);
        if (/session\/not-found|not.?found|404/i.test(why)) {
          invalidateSlangLearnerSession();
          log('黑话学习会话已失效：已清掉旧记录，下轮自动重建');
        }
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const results = parseResearchJson(output);
      for (const r of results) {
        const target = targets.find((e) => e.content === r.content);
        const entry = target && slangEntries.find((e) => e.id === target.id
          && normalizeSlangScope(e.scope) === normalizeSlangScope(target.scope));
        if (!entry) continue;
        // 只有明确确认（confirmed: true）的结果才写入解释字段；
        // 不确定/未确认的结果保留原状，允许后续再次研究。
        if (r.confirmed !== true) {
          log(`黑话研究：${r.content} 未确认，保留候选待后续研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
      }
      saveSlangStore();
      log(`黑话研究：已更新 ${results.length} 条候选解释`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function maybeQueueSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 300000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  // 黑话学习素材入口：群聊普通消息进入滚动窗口（命令/角色控制语不学；
  // 只学当前消息自己的文字，不学引用原文）。一代/二代共用。
  function feedSlangWindow(key, sender, plainContent) {
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 80) win.splice(0, win.length - 80);
    maybeQueueSlangExtraction(key);
  }

  // AI 提交黑话候选的限频：防止单个会话在短时间内刷大量候选。
  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  // 返回给 AI 的“公开黑话条目”（只含安全展示字段，不泄露内部字段）。
  //
  // 刻意**不含 evidence**：证据行的形状是 `{ key, sender, text, time }`，
  // 其中 text 是提交该词条的那个会话里的消息片段、key 是那个会话的名字。
  // 黑话库是全群共享的，带上 evidence 就等于让 A 群的 AI 读到 B 群的会话名和原话。
  // 控制台要证据走 `GET /api/slang`（原始条目，含 evidence，仅控制台可达）。
  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      updatedAt: e?.updatedAt ?? ''
    };
  }

  // 已确认黑话的公开列表（按出现次数排序，最多 injectMax 条）。
  function confirmedSlangListV2(currentKey) {
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return slangEntries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning && slangScopeVisible(e.scope, currentKey))
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  function withSlangContext(promptText, currentKey = '') {
    const now = new Date();
    const timeLine = `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (currentMode === 'closed-agent' && currentKey === `private:${String(cfg.ownerQQ ?? '')}`) {
      const st = getSocialV2State(currentKey);
      parts.push(`【私聊媒体工具】key="${currentKey}"；【会话令牌】${st.agentToken}。查看或发送收藏表情时必须带上此 key 和 token；仅限当前管理员私聊。`);
    }
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, currentKey);
      if (block) parts.push(block);
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否则这是一个「静默无响应」陷阱：消息全被丢弃，用户只看到 QQ 上毫无反应。
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // DSH 侧
  // 宿主（DSH 桌面版）每次启动的 GUI 端口是动态的，config.json 里写死的 baseUrl 会过时。
  // 连之前实测一次：活着就用配置值，死了扫本机监听端口找回宿主，避免整个桥接静默失联。
  try {
    const liveBaseUrl = await resolveLiveDshBaseUrl(cfg.dsh.baseUrl);
    if (liveBaseUrl && liveBaseUrl !== cfg.dsh.baseUrl) {
      log(`ℹ️  DSH 地址已自动更正：${cfg.dsh.baseUrl} → ${liveBaseUrl}（宿主重启后端口会变，config.json 里旧的不用手改）`);
      cfg.dsh.baseUrl = liveBaseUrl;
    }
  } catch (error) {
    log(`⚠️  DSH 地址探测失败（继续用配置值 ${cfg.dsh.baseUrl}）：${error?.message ?? error}`);
  }
  const api = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
    token: cfg.dsh.authToken,
    // true=用户在 config.json 里显式填的；false=从日志猜的。猜来的不优先于离线铸造。
    tokenExplicit: cfg.dsh.authTokenExplicit === true,
    header: cfg.dsh.authHeader,
    prefix: cfg.dsh.authPrefix,
    // 默认只允许把 launch token 交给回环地址；远程 DSH 需要显式 opt-in（见 dsh-client.ensureAuth）。
    allowRemote: cfg.dsh.allowRemote === true
  });
  // 宿主（DSH 桌面版）随时可能被重启，GUI 端口随之变化。每 3 分钟实测一次：
  // 配置的地址活着就什么也不做；死了就扫本机端口把宿主找回来，并原地改这个客户端的 baseUrl
  // （AbstractApiClient 每次请求都读 this.baseUrl，所以不用重建客户端）。
  const dshEndpointWatch = setInterval(async () => {
    try {
      const liveBaseUrl = await resolveLiveDshBaseUrl(cfg.dsh.baseUrl);
      if (liveBaseUrl && liveBaseUrl !== cfg.dsh.baseUrl) {
        log(`ℹ️  DSH 地址自动更正：${cfg.dsh.baseUrl} → ${liveBaseUrl}`);
        cfg.dsh.baseUrl = liveBaseUrl;
        api.baseUrl = liveBaseUrl;
      }
    } catch (error) {
      log(`⚠️  DSH 地址巡检失败：${error?.message ?? error}`);
    }
  }, 180000);
  dshEndpointWatch.unref?.();
  // DSH 的模型目录 RPC：0.1.5 是 `session/modelCatalog`。**不能走基类门面**
  // `api.sessions.modelCatalog` —— 桥接钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 门面里根本没有这个方法（只有 `models` → 已下线的 `session/models`），
  // 调用会抛 “api.sessions.modelCatalog is not a function”，让思考强度档位静默退回内置清单。
  // 这里直接用桥接自己覆写的 callUnary（它本来就是为「不依赖旧版客户端域方法」而存在的），
  // 并保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”
  // 【会话内对话·拦截发群】爸爸 2026-10-30 明确要求：他在 DSH 会话里跟她说的话，她的回复别再倒进群里。
  // 判据不靠提示词（唤醒提示只注入一次，他在 GUI 里追问时模型仍按「回群里」运作，实测无效），
  // 而是看 turn/start 是不是桥接投递引起的：桥接投递后 8 秒内的 turn 是「群里有消息」，
  // 更久才出现的 turn 只可能是主人自己在 GUI 里打字。命中就标记，之后的发群一律拒绝。
  const v2BridgePromptAt = new Map(); // key -> timestamp：桥接最近一次投递唤醒提示的时刻
  const v2UserTypedAt = new Map(); // key -> timestamp：主人在 DSH 会话里手打触发的那一轮
  function v2GuardKey(key) {
    const raw = String(key ?? '').trim();
    if (!raw) return '';
    try {
      return canonicalV2Key(raw) ?? normalizeConvKeyInput(raw) ?? raw;
    } catch {
      return raw;
    }
  }
  function v2NoteBridgePrompt(key) {
    const k = v2GuardKey(key);
    if (k) v2BridgePromptAt.set(k, Date.now());
  }
  // 【会话内对话·跨槽兜底】发送端点的 key 是「发送目标」（/api/send/private 的 key 永远是
  // private:主人号），而手打标记挂在「来源槽」上（他在哪个槽打字：group:xxx、private:xxx）。
  // 两者名字不同时旧判定永远匹配不上 —— 实测就是在学习槽里问、她把答案倒进私聊。
  // 所以再加一层：只要有任一手打轮还没结束，一切 QQ 发送都拒绝。宁可群里少回一句，
  // 也不能把私聊当消音室。
  //
  // 这把锁按 **sessionId** 记账，不按 key：turn/end 到达时 isCurrentSession(key, sessionId)
  // 可能已经判 false（会话切走/归档/重置），按 key 清就会漏清，标记一路挂到 10 分钟租约，
  // 期间她在 QQ 上一句话都发不出去 —— 那比漏发严重得多。
  const v2HandTypedSessions = new Map(); // sessionId -> timestamp：正在跑、尚未 turn/end 的手打轮
  const V2_HAND_TYPED_LEASE_MS = 10 * 60 * 1000; // turn/end 真丢了也不会永久封死
  // key -> 本回合开始时收到的最后一条消息 seq。回合结束时拿它做差集，判断
  // 「这一轮跑的过程中群里又说了什么、而模型完全不知道」。画图/看视频这类长任务
  // 动辄 40~120 秒，期间的消息以前既不会进 pendingWakeReasons（那只收满足唤醒
  // 条件的那几条），又会被收尾的 mark_read 一起标读，于是「干完活回来就瞎了」。
  const turnStartUnreadSeq = new Map();
  function v2PruneHandTyped() {
    const now = Date.now();
    for (const [k, at] of v2HandTypedSessions) {
      if (now - at > V2_HAND_TYPED_LEASE_MS) v2HandTypedSessions.delete(k);
    }
  }
  function v2NoteTurnStart(key, wakeRound, sessionId) {
    const k = v2GuardKey(key);
    const sid = sessionId == null ? '' : String(sessionId);
    if (!k) return;
    const sentAt = v2BridgePromptAt.get(k) ?? 0;
    const gap = Date.now() - sentAt;
    // wakeRound=true 说明这一轮是桥接投递唤起的（群里有消息 / 自习 / 提醒），照常可以发群。
    if (wakeRound || gap <= 8000) {
      v2UserTypedAt.delete(k);
      if (sid) v2HandTypedSessions.delete(sid);
      log(`[会话内对话] ${k} 的 turn 由桥接触发（${Math.round(gap / 1000)}s）→ 正常发群`);
    } else {
      v2UserTypedAt.set(k, Date.now());
      if (sid) v2HandTypedSessions.set(sid, Date.now());
      log(`[会话内对话] ${k} 的 turn 不是唤醒回合且距上次投递 ${Math.round(gap / 1000)}s → 判定主人在会话里手打，本轮禁发一切 QQ 消息`);
    }
  }
  function v2NoteTurnEndBySession(sessionId) {
    const sid = sessionId == null ? '' : String(sessionId);
    if (sid) v2HandTypedSessions.delete(sid);
  }
  function v2HasActiveHandTyped() {
    v2PruneHandTyped();
    return v2HandTypedSessions.size > 0;
  }
  function v2SessionInterjectionError(key) {
    key = v2GuardKey(key);
    // ① 精确判：这条发送的目标会话自己就有一轮手打在跑。
    // ② 兜底判：别的槽正在手打（他在学习槽/私聊槽问，她转手往任意 QQ 会话倒）。
    // 【2026-10-30 改】群聊、私聊、学习槽全拦：主人在 DSH 会话里问的，答案就留在会话里。
    // 旧版只拦 group:，结果他问话时群被拦住了、她转手倒进私聊（学习槽问完就发私聊），照样漏。
    // QQ 那边真有人发消息时这一轮会被判成 wakeRound（见 v2NoteTurnStart），根本走不到这里。
    const typedAt = key ? (v2UserTypedAt.get(key) ?? 0) : 0;
    const sameSlotTyped = typedAt > 0 && typedAt > (v2BridgePromptAt.get(key) ?? 0);
    // 旧版这里有一条「目标槽 120 秒内刚被桥接投递过就放行」的豁免，已删：投递只是把 prompt
    // 塞进队列，真正开新 turn 要等当前这轮跑完。手打轮还在跑时群里来消息，那条豁免会让手打轮
    // 的答案照样倒进群里 —— 正是要堵的那条路。
    // 现在只认两个事实：这个槽自己有一轮手打在跑，或者别的槽有一轮手打在跑。都没有才放行。
    if (!sameSlotTyped && !v2HasActiveHandTyped()) return null;
    return '这一轮是主人在 DSH 会话里直接跟你说话（会话内对话），不是 QQ 那边有人在找你：群聊、私聊一个都不许发，把要说的话写在正文里就行。主人要的答案他就在这个会话里看。如果主人明确要你发到某个 QQ 会话，让他把这句话再说一遍并说明是发给谁。';
  }
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  // key -> 开始等待的时间戳（带租约）：正在执行 qq_wait_for_messages 长轮询的会话，防止同一会话并发挂起。
  // 存时间戳而不是单纯放进 Set，是因为 handler 中间任何异常都会跳过 finishWait ——
  // 那样这个 key 会被永远 429 掉（DSH 的 fetch 不会主动断开连接，req 'close' 也不会触发）。
  const activeWaits = new Map();
  // 正在进行的等待的**返回值**：leaseKey -> { promise, startedAt, resolve }。
  // 2026-10-28 审计修复：同一个会话的第二个 qq_wait_for_messages 以前直接 429，
  // 模型看到报错会立刻重试 → 再 429，两分钟里空转 9 次（10-27T04:43–04:45 实测）。
  // 现在改为「并入」：第二次调用直接 await 同一份 promise，拿到与第一次完全相同的
  // 返回体（同一批 newMessages + 同一个 readThroughSeq），不再有错误可重试。
  const pendingWaits = new Map();
  /**
   * 单次等待的租约上限：正常等待最长 = timeout 预算 + 静默窗口 + 5s 余量，
   * 这里给足余量；超过就认为上一次是异常退出留下的残留，允许新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  /**
   * 回合判忙租约：只要 `turn/start` 的结束信号（turn/end）丢了，会话就会**永久**判忙，
   * 之后所有唤醒只进 pendingWakeReasons、QQ 上表现为「它不理我了」，只能重启（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分钟，最长工具调用（DSH 的 toolCallTimeoutMs）≈12 分钟，15 分钟足以覆盖任何
   * **还活着**的回合。过期只是不再判忙：collector 本身保留，真回复照常 flush，只是允许新唤醒排队。
   */
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  // 快照里恢复出来的「断线时仍在跑」的回合只保留一小段宽限：它的 turn/end 若真会到，
  // 几十秒内就到；等不到说明那回合已经死了（DSH 重启/工具长挂）。继续按满租约判忙会让
  // 会话在每次桥接重启后卡 15 分钟，所有 @ 只能排队 —— 那才是真正的延迟来源（#93）。
  const RESTORED_TURN_GRACE_MS = 45 * 1000;
  const turnLeaseNoted = new Set(); // 租约过期的日志去重（每个 session 只记一次）
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 新版 DSH 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上。
  for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
  const sessionPromises = new Map(); // key -> create promise（防并发重复创建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // ── 断线窗口内完成回合的补发游标 ────────────────────────────────────────────
  //
  // 事件流断开时 pumpMux 的 finally 会清空 collectors；重连快照只恢复「有 turn/start、
  // 没有 turn/end」的回合（rebuildInFlightCollector）。如果一个回合在断线窗口内已经跑完，
  // 快照里虽然有完整回复，但不会再有一条 live `turn/end` 来触发发送 —— 这条回复会永久
  // 静默丢失（chat / closed-agent 下表现为「DSH 明明答了，QQ 没收到」）。
  //
  // 这里把「最近一次已交付的事件序号」和「已开始但未结束的 turn」持久化到 state/：
  //   · DSH 的 SessionEvent 自带单调递增的 `seq`，用它当水位比 turn id 可靠 ——
  //     快照窗口截断后仍能判断「窗口里的回合是不是在游标之后」；
  //   · live turn/end 在任何发送分支之前推进 deliveredSeq —— 已投递的回合不会被重放；
  //   · 旧版游标/无 seq 事件退回 turn id 锚点，保证升级与测试夹具仍可用。
  // 游标按 sessionId 存；会话退役/重置时清理，文件只保留当前仍有映射的会话。
  const DELIVERY_CURSOR_FILE = path.join(STATE_DIR, 'delivery-cursors.json');
  const deliveryCursors = new Map(); // sessionId -> { deliveredTurn, deliveredSeq, inflightTurn, inflightSeq }
  // 启动早期 mux 快照可能先于 refreshMode 到达；此时 currentMode 还是初始值 'chat'，
  // 不能拿它判断是否补发（实际可能是 reserved2，补发会把内部文本当普通回复发出去）。
  const pendingDeliveryReplays = new Map(); // sessionId -> records[]
  const deliveryLocks = new Map(); // sessionId -> Promise：同一会话的快照补发串行，避免并发重复

  const eventSeq = (value) => {
    if (value === null || value === undefined || value === '') return -1;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : -1;
  };

  /** 同一会话的补发任务排成一条链：后到的快照等前一个补发结束，读到的是已推进的游标。 */
  function runWithDeliveryLock(sessionId, task) {
    const previous = deliveryLocks.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    let tail;
    tail = run.catch(() => {}).finally(() => {
      if (deliveryLocks.get(sessionId) === tail) deliveryLocks.delete(sessionId);
    });
    deliveryLocks.set(sessionId, tail);
    return run;
  }

  function loadDeliveryCursors() {
    const raw = readJsonSafe(DELIVERY_CURSOR_FILE, null);
    const sessions = raw?.sessions;
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
    for (const [sessionId, value] of Object.entries(sessions)) {
      if (!sessionId || !value || typeof value !== 'object') continue;
      const deliveredTurn = typeof value.deliveredTurn === 'string' ? value.deliveredTurn : '';
      const inflightTurn = typeof value.inflightTurn === 'string' ? value.inflightTurn : '';
      const deliveredSeq = eventSeq(value.deliveredSeq);
      const inflightSeq = eventSeq(value.inflightSeq);
      if (deliveredTurn || inflightTurn || deliveredSeq >= 0 || inflightSeq >= 0) {
        deliveryCursors.set(sessionId, { deliveredTurn, deliveredSeq, inflightTurn, inflightSeq });
      }
    }
  }

  function saveDeliveryCursors() {
    const sessions = {};
    for (const [sessionId, value] of deliveryCursors) {
      if (!reverse.has(sessionId)) continue;
      if (!value?.deliveredTurn && !value?.inflightTurn && !(value?.deliveredSeq >= 0) && !(value?.inflightSeq >= 0)) continue;
      sessions[sessionId] = {
        ...(value.deliveredTurn ? { deliveredTurn: value.deliveredTurn } : {}),
        ...(value.deliveredSeq >= 0 ? { deliveredSeq: value.deliveredSeq } : {}),
        ...(value.inflightTurn ? { inflightTurn: value.inflightTurn } : {}),
        ...(value.inflightSeq >= 0 ? { inflightSeq: value.inflightSeq } : {})
      };
    }
    try {
      atomicWriteJson(DELIVERY_CURSOR_FILE, { version: 1, sessions });
    } catch (error) {
      // 写不进去只影响「极端时可能重复补发一次」，不能影响主链路。
      log(`交付游标写入失败（重连补发可能重复一次）：${error?.message ?? error}`);
    }
  }

  function markTurnStarted(sessionId, turn, seq) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    if (current.inflightTurn === value && current.inflightSeq === seqValue) return;
    current.inflightTurn = value;
    if (seqValue >= 0) current.inflightSeq = seqValue;
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function markTurnDelivered(sessionId, turn, seq) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    const currentSeq = eventSeq(current.deliveredSeq);
    const nextSeq = Math.max(currentSeq, seqValue);
    // 迟到补发（seq 更小）不能把 deliveredTurn 改回更旧的回合；水位只取 max。
    const advanceTurn = currentSeq < 0 || seqValue >= currentSeq;
    const changed = (advanceTurn && current.deliveredTurn !== value)
      || nextSeq !== currentSeq
      || (current.inflightTurn === value);
    if (!changed) return;
    if (advanceTurn) current.deliveredTurn = value;
    current.deliveredSeq = nextSeq;
    if (current.inflightTurn === value) current.inflightTurn = '';
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function forgetDeliveryCursor(sessionId) {
    if (!sessionId || !deliveryCursors.delete(sessionId)) return;
    saveDeliveryCursors();
  }

  loadDeliveryCursors();

  /**
   * 从快照 records 重建「已完成回合」：按 turn/start → assistant/message → turn/end 折叠，
   * 并记录该回合里是否成功调用过 QQ 发送类 MCP 工具（那种回合已由工具发出，不能再补发）。
   * 只认有 turn/end 的回合；开放回合交给 rebuildInFlightCollector。
   */
  function completedTurnsFromRecords(records) {
    if (!Array.isArray(records) || records.length === 0) return [];
    const turns = [];
    const callNames = new Map();
    let current = null;
    for (const entry of records) {
      const event = entry?.type === 'event' ? entry.event : entry;
      if (!event || typeof event !== 'object') continue;
      const seq = eventSeq(entry?.seq ?? event.seq);
      if (event.type === 'turn/start') {
        const turn = String(event.data?.turn ?? '');
        current = turn
          ? { turn, text: '', reasonKind: '', sendToolSucceeded: false, maxSeq: seq, endSeq: -1 }
          : null;
        if (current) turns.push(current);
        callNames.clear();
        continue;
      }
      if (!current) continue;
      if (seq >= 0) current.maxSeq = Math.max(current.maxSeq, seq);
      if (event.type === 'assistant/message') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') current.text += block.text;
        }
      } else if (event.type === 'tool/call') {
        const callId = event.data?.callId;
        if (callId != null) callNames.set(String(callId), String(event.data?.name ?? ''));
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId;
        const toolName = callId != null ? callNames.get(String(callId)) ?? '' : '';
        const resultBlock = event.data?.message?.content?.[0];
        const isError = event.data?.message?.isError === true || resultBlock?.isError === true;
        if (!isError && isSendToolName(toolName)) current.sendToolSucceeded = true;
        if (callId != null) callNames.delete(String(callId));
      } else if (event.type === 'turn/end') {
        if (String(event.data?.turn ?? '') !== current.turn) continue;
        current.reasonKind = String(event.data?.reason?.kind ?? '');
        current.endSeq = Math.max(current.maxSeq, seq);
        current = null;
        callNames.clear();
      }
    }
    return turns.filter((turn) => turn.reasonKind);
  }

  /**
   * 补发重连快照里「断线期间已经完成、但没有走到 live turn/end」的回复。
   * 只在 chat / closed-agent 启用：reserved2 的文本由 AI 自己用工具发送，
   * reserved 代仿真有独立的静默/退场语义，不能把内部输出当普通回复补发。
   */
  async function replayCompletedTurns(sessionId, records) {
    if (currentMode !== 'chat' && currentMode !== 'closed-agent') return;
    const key = reverse.get(sessionId);
    if (!key || !isCurrentSession(key, sessionId)) return;
    const completed = completedTurnsFromRecords(records);
    if (completed.length === 0) return;

    const cursor = deliveryCursors.get(sessionId);
    const watermark = cursor && cursor.deliveredSeq >= 0 ? cursor.deliveredSeq : null;
    const hasAllSeqs = completed.every((turn) => turn.endSeq >= 0);
    let missed = null;
    if (watermark != null && hasAllSeqs) {
      // 首选 seq 水位：即使旧游标已经掉出快照窗口，窗口内 endSeq > 水位的回合仍然是新的。
      missed = completed.filter((turn) => turn.endSeq > watermark);
    } else {
      // 旧版游标（或事件没有 seq）：退回 turn id 锚点。
      if (cursor?.deliveredTurn) {
        const index = completed.findIndex((turn) => turn.turn === cursor.deliveredTurn);
        if (index >= 0) missed = completed.slice(index + 1);
      }
      // 已交付锚点不在窗口内时，仍可用「已开始但未结束」的回合兜底（首轮崩溃/窗口截断）。
      if (missed == null && (cursor?.inflightTurn || cursor?.inflightSeq >= 0)) {
        if (cursor.inflightTurn) {
          const index = completed.findIndex((turn) => turn.turn === cursor.inflightTurn);
          if (index >= 0) missed = completed.slice(index);
        }
        if (!missed && cursor.inflightSeq >= 0 && hasAllSeqs) {
          missed = completed.filter((turn) => turn.endSeq >= cursor.inflightSeq);
        }
      }
    }
    if (missed == null) {
      // 没有任何锚点 = 升级前就存在、无法证明哪条还没交付的历史。绝不整窗重发；
      // 把游标推进到窗口里最后一个已完成回合，后续快照就不会反复扫描这段历史。
      if (!cursor?.deliveredTurn && watermark == null) {
        const last = completed[completed.length - 1];
        markTurnDelivered(sessionId, last.turn, last.endSeq);
        log(`重连快照：初始化 ${key} 的交付游标（跳过窗口内 ${completed.length} 个历史回合）`);
      }
      return;
    }

    for (const turn of missed) {
      if (turn.reasonKind !== 'completed' || !turn.text.trim()) {
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      const plain = mdToPlain(turn.text);
      if (!plain.trim() || isSilentMarker(plain)) {
        if (isSilentMarker(plain)) log(`重连补发跳过 ${key} turn ${turn.turn}：模型选择了静默标记`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (turn.sendToolSucceeded) {
        log(`重连补发跳过 ${key} turn ${turn.turn}：该回合已通过 MCP 发送工具发出`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (shouldBlockSilentReply(key)) {
        log(`静默模式，重连补发跳过在途回复 (${key})`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownTokenFragment(plain))) {
        log(`⚠️ 断线期间的回复被安全策略拦截 (${key})，未补发`);
        appendActivity(`${key} 断线期间 agent 回复被拦截（疑似敏感信息/会话令牌）`);
        markTurnDelivered(sessionId, turn.turn, turn.endSeq);
        continue;
      }
      log(`重连补发断线期间完成的回复 (${key}, turn ${turn.turn}, seq ${turn.endSeq}, ${plain.length} 字)`);
      await sendToQQ(key, plain, { ai: true });
      if (!lastSendSucceeded(key)) {
        log(`重连补发发送失败，保留游标以便下次重连重试 (${key}, turn ${turn.turn})`);
        return;
      }
      appendActivity(`${key} 重连补发 agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
      markTurnDelivered(sessionId, turn.turn, turn.endSeq);
    }
  }

  async function handleSessionSnapshot(sessionId, snapshot) {
    recordSessionSnapshot(sessionId, snapshot);
    const records = snapshot?.records;
    if (!modeKnown) {
      // 模式尚未确定：先暂存，等 refreshMode() 给出真实模式后再判断（见 replayDeferredDeliveries）。
      if (Array.isArray(records) && records.length > 0) pendingDeliveryReplays.set(sessionId, records);
      return;
    }
    try {
      await runWithDeliveryLock(sessionId, () => replayCompletedTurns(sessionId, records));
    } catch (error) {
      // 补发失败不能把 DSH 事件流打断（否则重连风暴会放大成持续掉线）。
      log(`重连补发快照失败 ${sessionId}: ${error?.message ?? error}`);
    }
  }

  async function replayDeferredDeliveries() {
    if (!modeKnown || pendingDeliveryReplays.size === 0) return;
    const pending = [...pendingDeliveryReplays.entries()];
    pendingDeliveryReplays.clear();
    for (const [sessionId, records] of pending) {
      try {
        await runWithDeliveryLock(sessionId, () => replayCompletedTurns(sessionId, records));
      } catch (error) {
        log(`暂存快照补发失败 ${sessionId}: ${error?.message ?? error}`);
      }
    }
  }

  // ── Token 用量账本（控制台「令牌与花费」） ───────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  const priceTable = resolvePriceTable(cfg.pricing);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    // 会话 → QQ 会话归属：学习会话单独记账，其余未知会话归入「未归属」。
    resolveKey: (sessionId) => {
      const raw = reverse.get(sessionId);
      if (raw) return baseKeyOfConv(raw);
      return (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId))
        ? 'internal:黑话学习'
        : undefined;
    }
  });

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.dsh?.model || 'deepseek-flash';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条会话事件到 token 账本；任何异常都不能影响 QQ 主链路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model,
        provider: event?.data?.provider ?? known?.provider
      });
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  /**
   * 处理会话开场快照：
   * 1. `projections.tokenUsage` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  /**
   * 重连后重建「断线时正在跑的那个回合」的 collector。
   *
   * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
   * 旧状态会让回复重复累加）。而重连时 DSH **只**通过开场快照重放历史 —— 快照被刻意
   * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
   * `turn/start` 再也补不回来：重连后到达的 live `turn/end` 找不到对应回合，
   * `createTurnCollector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
   * 日志里没记录、token 却照付）。
   *
   * 修法：只把「有 turn/start 但没有 turn/end」的回合重放进 collector ——
   * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
   */
  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      // 只回放未结束回合的文本来源：turn/start 建立回合，assistant/message 累积文本。
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「DSH 重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn/end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(sessionId)) {
      // 起点往前挪到「租约只剩 RESTORED_TURN_GRACE_MS」的位置：恢复出来的回合只再忙一小段。
      v2TurnStartAt.set(sessionId, Date.now() - (TURN_BUSY_LEASE_MS - RESTORED_TURN_GRACE_MS));
    }
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  // 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
  // 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  let dshReady = false;
  let dshCheckStarted = false;
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探测只启动一次（见 startSnowlumaWatch）
  let currentMode = 'chat'; // chat | closed-agent | reserved（仿真模式，由 DSH settings / state/mode.json 驱动）
  let lastMode = currentMode;
  // refreshMode() 是否已经给出过**真实**模式。启动早期 currentMode 只是初始值 'chat'，
  // 不能拿它做「要不要补发 reserved2 内部文本」这类判断。
  let modeKnown = false;
  // closed-agent 模式使用的 DSH agent preset：留空表示「用 DSH 自己声明的默认 preset」。
  // 旧版本这里硬编码 'router-standard'，但 DSH 0.1.5 已移除该 preset，硬编码会导致
  // 创建出的会话挂不上 preset，进而被 DSH 套上 standard（含本地工具）。
  let closedAgentPreset = '';
  // DSH 侧真实的 preset 清单与默认 preset：旧版本这里是硬编码的 'router-standard'，
  // 但 DSH 0.1.5 已不存在该 preset，硬编码会让 closed-agent 模式永远挂不上 preset。
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到时用列表里的 isDefault
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // 「DSH 重启中，消息已排队」提示：按会话冷却，避免恢复前后的多条消息各提示一次。
  const sendQueueHintOnce = async (key) => {
    const now = Date.now();
    if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
      queuedHintAt.set(key, now);
      await sendToQQ(key, '⏳ 系统服务重启中，消息已排队，恢复后自动处理。');
    }
  };

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 从 DSH settings 读取桥接模式；命名空间未注册时回退本地 state/mode.json
  async function refreshMode() {
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      // DSH 的默认 preset（`agent-presets` 命名空间的 default）——closed-agent 的兜底值来源
      const presetNs = s.namespaces.find((n) => n.ns === 'agent-presets');
      const defaultPreset = settingFromDshNamespace(presetNs, 'default');
      if (typeof defaultPreset === 'string' && defaultPreset) {
        dshDefaultPreset = defaultPreset;
      }
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode');
      // 规范化后再比较：`simulation` 也走这里（见 MODE_INPUT_ALIASES）。
      // 读取必须 user 层优先：DSH 0.2.0-rc.2 写完 settings 后同进程内 value 不更新，
      // 只读 value 会让控制台切的模式被 5 秒轮询改回去（issue #22）。
      const fromDsh = normalizeModeInput(settingFromDshNamespace(ns, 'mode'));
      if (fromDsh) {
        currentMode = fromDsh;
        // DSH 设置页也可配置管理员 QQ；**留空表示不覆盖 config.json**
        // （见 plugins/qq-mode-console 的 schema 描述）。这里必须显式判断空串：
        // normalizeOwnerQQ('') 返回 null，若照旧 `!== undefined` 就直接赋值，
        // 设置页每次轮询都会把 config.json 里的 ownerQQ 抹成 null —— 而 5 秒一次的
        // refreshMode 会让它「几秒后必然发生」，后果是 closed-agent 谁都不放行、
        // 审批/提问永远等不到管理员回答。
        const rawOwnerValue = settingFromDshNamespace(ns, 'ownerQQ');
        if (rawOwnerValue !== undefined) {
          const rawOwner = String(rawOwnerValue ?? '').trim();
          if (rawOwner) {
            try {
              cfg.ownerQQ = normalizeOwnerQQ(rawOwner);
            } catch (error) {
              log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
            }
          }
        }
        // DSH 的 qq-mode schema 只有 mode / ownerQQ 两个字段，没有 closedAgentPreset；
        // 该值仍以本地 state/mode.json 为准（用 typeof 判断，允许用空串显式清空），
        // 否则这里提前 return 会让控制台的 preset 下拉变成永远不生效的死设置。
        const localPreset = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
        if (typeof localPreset?.closedAgentPreset === 'string') {
          closedAgentPreset = localPreset.closedAgentPreset;
        }
        modeKnown = true;
        return;
      }
    } catch {}
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) currentMode = fromLocal;
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      closedAgentPreset = local.closedAgentPreset;
    }
    modeKnown = true;
  }

  /** 拉取 DSH 当前可用的 agent preset 清单（供控制台下拉与 closed-agent 兜底使用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /** 当前模式是否允许该会话进入 */
  function modeAllowed(key, kind, id, cfg, mode) {
    if (mode === 'closed-agent') {
      // 封闭 agent 模式：仅 owner 私聊
      return key === `private:${String(cfg.ownerQQ ?? '')}`;
    }
    // chat / reserved / reserved2（仿真模式，暂同 chat 白名单）
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一个 preset 名。
   *
   * strict=false（closed-agent，仅 owner 私聊）：名字不可用时回退到 DSH 默认 preset ——
   *   那里本来就用完整工具面，回退不构成提权。
   * strict=true（chat / reserved / reserved2，会话可能属于 QQ 群）：名字不可用时返回 ''，
   *   表示「没有可安全使用的 preset」，由调用方拒绝建会话（fail-closed）。
   *   **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   *   一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /** 当前模式下的会话预设；返回 undefined 表示「该模式下没有可安全使用的 preset」 */
  function modePreset(key, mode, cfg) {
    key = baseKeyOfConv(key);
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    // 二代仿真模式优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设。
    // 非 closed-agent 一律 strict：宁可建不出会话，也不给群聊套上带本地工具的默认 preset。
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    key = baseKeyOfConv(key);
    const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', currentMode === 'closed-agent' ? cfg.ownerQQ : null]);
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、二代状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    turnNoticeTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
  }

  // 真正干活的是 retireSessionOne（只管传进来的那一个槽）；retireSession 负责把 base 与 #guest 一起清。
  function retireSessionOne(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    forgetDeliveryCursor(sessionId);
    collectors.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    api.events.forget?.(sessionId);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  function reconcileSessionPolicies() {
    // DSH preset 清单未知时**绝不能**做退役判定。
    //
    // 为什么：`sessionPolicy()` 包含 `modePreset()` 的结果，而 `modePreset()` 依赖
    // `dshPresetIds`（来自 DSH 的 `agentPresets/list`）。启动瞬间或一次瞬时失败时
    // 这个清单可能是空的，`resolvePresetName(strict)` 于是返回 ''，算出来的策略就变成
    // `["reserved2","",null]` —— 与已存的 `["reserved2","qq-chat-v2",null]` 不等，
    // 于是**所有** QQ 会话在这一个 tick 里被集体退役：DSH 会话被停掉归档、agentToken 轮换、
    // 映射删除，每个群的上下文全丢，日志里只有一句「会话权限已变化」。
    // 一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  // 这个会话 key 当前挂在哪个 DSH 会话上（管理员档优先，群友档兜底）。
  function anySessionIdFor(key) {
    const base = baseKeyOfConv(key);
    return state.sessions[slotKeyForScope(base, "owner")]
      ?? state.sessions[slotKeyForScope(base, "guest")]
      ?? null;
  }
  // 清一个对话时，管理员档和群友档都要清（不然 /reset 之后群友那半截历史还留着）。
  function retireSession(key) {
    const base = baseKeyOfConv(key);
    const guestSlot = slotKeyForScope(base, "guest");
    retireSessionOne(key);
    if (guestSlot !== key) retireSessionOne(guestSlot);
    forgetConversationCaches(base);
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：单飞锁只是「别并发跑」，不能把后来的请求直接丢掉。
    // 旧写法在 flush 正在 await 时（一次失败可能卡上 60 秒）把重试定时器的调用直接 return，
    // 于是**再也没有人重新排一次 flush**，队列里的消息会一直躺到下次收到新消息为止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 队列里还有东西才继续；用 setTimeout 让出一次事件循环，避免同步递归。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  // DSH 端点自愈：桌面版（Electron）用 `--port 0` 启动 Web 宿主，**每次启动端口都变**
  // （实测 65292 / 55279 / 61981 / 50996），而 config.json 的 dsh.baseUrl 是固定值。
  // 不修这一条的话：用户重启一次 DSH，桥接就永远停在「⚠️ DSH 不可用（重启中？）」，
  // QQ 侧表现为完全不回消息，日志里也不会出现任何 401（地址是死的，请求根本没到 DSH）。
  // 只在探活**失败**时触发：成功路径一个额外请求都不发。见 src/dsh-endpoint.js。
  const DSH_REDISCOVER_COOLDOWN_MS = 30 * 1000;
  let dshRediscoverAfter = 0;
  const rediscoverDshBase = async () => {
    if (cfg.dsh?.autoDiscoverPort === false) return false;
    if (Date.now() < dshRediscoverAfter) return false;
    dshRediscoverAfter = Date.now() + DSH_REDISCOVER_COOLDOWN_MS;
    const previous = api.resolveBase();
    let found = null;
    try {
      found = await discoverDshBaseUrl({ current: previous, log });
    } catch (error) {
      log('DSH 端点自愈异常:', error?.message ?? error);
      return false;
    }
    if (!found || found === previous) return false;
    api.rebind(found);
    log(`DSH 端点已自愈：${previous} → ${found}（桌面版每次启动端口随机）`);
    return true;
  };
  const checkDsh = async () => {
    let ok = false;
    try {
      await api.settings.describe({});
      ok = true;
    } catch {}
    // 配置里的地址探不通时，先试着找出「真正在跑的那个 DSH」，再下不可用的结论。
    if (!ok && await rediscoverDshBase()) {
      try {
        await api.settings.describe({});
        ok = true;
      } catch {}
    }
    if (ok) {
      await refreshMode();
      // DSH 起来后拉一次 preset 清单；DSH 重启（dshReady 由 false 变 true）时再拉一次。
      if (!dshReady || dshPresetIds.length === 0) {
        try { await refreshPresetList(); } catch {}
      }
      reconcileSessionPolicies();
      if (!dshReady) {
        dshReady = true;
        lastMode = currentMode;
        log(`DSH 已就绪（模式: ${currentMode}）`);
        if (currentMode === 'reserved2') {
          // 首次确定模式为 reserved2 后再恢复持久化的有限睡眠定时器，
          // 避免在 initial chat 模式下设置定时器导致 timeout 唤醒被模式守卫吞掉。
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已确定为 reserved2，恢复有限睡眠定时器');
          scheduleCatchupAtNextBoundary();
          // 热榜预热：起床先拉一次，之后每 30 分钟刷新（失败静默，不影响唤醒）。
          void refreshHotTrend();
          const hotTrendTimer = setInterval(() => { void refreshHotTrend(); }, HOT_TREND_TTL_MS);
          hotTrendTimer.unref?.();
        }
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
        // DSH 恢复后，把离线期间攒下的黑话学习窗口补触发
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      } else if (currentMode !== lastMode) {
        if (lastMode === 'reserved' && currentMode !== 'reserved') {
          cleanupSocialForModeChange();
          log('桥接模式已离开一代仿真模式，清理社交状态');
        }
        if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
          clearAllSocialV2Timers();
          drainAllPromptQueues('模式切换，已取消排队中的投递');
          log('桥接模式已离开二代仿真模式，清理 reserved2 定时器与排队投递');
        }
        if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已进入二代仿真模式，重建有限睡眠定时器');
        }
        log(`桥接模式已切换为: ${currentMode}`);
        lastMode = currentMode;
      }
      // 启动早期到达的快照在模式未知时只暂存；模式/会话策略确定后再决定是否补发。
      void replayDeferredDeliveries();
    } else if (dshReady) {
      dshReady = false;
      log('⚠️ DSH 不可用（重启中？），QQ 消息将入队等待');
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  const snowlumaHealth = {
    lastPacketAt: 0,      // 最近一个来自 SnowLuma 的事件包（含 meta/心跳）
    lastPacketKind: '',
    accountOnline: null,  // bot_status 的 online/offline（需要较新的 SnowLuma 运行时）
    good: null,           // 接收链路健康度：来自心跳 status.good / get_status.good
    goodSource: '',       // 'heartbeat' | 'get_status' —— 便于诊断"这条判断从哪来"
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,      // 当前是否处于"已告警"状态（边沿触发，避免刷屏）
    reason: '',
    // 是否成功连上过一次。用来区分「启动期第一次连不上（必然，等 WS token 自愈）」
    // 和「本来连着、后来断了」—— 后者才是需要人看的故障，前者不该报成"错误"。
    everConnected: false,
  };

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.lastPacketAt = Date.now();
    snowlumaHealth.lastPacketKind = String(kind ?? '');
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    snowlumaHealth.good = good;
    snowlumaHealth.goodSource = source;
    snowlumaHealth.goodError = '';
    snowlumaHealth.goodCheckedAt = Date.now();
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明确自报** good=false 才算"确认坏了"（接收链路）。
    // 「静默」只能说明连它的进程/WS 都没动静了 —— 那是**另一个**故障面，措辞必须分开。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，'
        + '消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），并考虑升级 SnowLuma。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包（连 30 秒一次的心跳都没有）。`
        + '这说明 SnowLuma 的 OneBot 服务/进程本身可能已经卡住或不在了，而不只是收不到 QQ 数据；'
        + '请直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只读 snowlumaHealth.connected（由 bot 的 open/close 维护），**不要**在这里引用
      // `bot`：它在本闭包里声明得晚得多（`const`，TDZ），一旦有人把本函数提前调用就会
      // 抛 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
    };
  }

  /** 边沿触发地告警/恢复，避免每轮探测都刷一行日志。 */
  function reportSnowlumaHealth() {
    const snap = snowlumaHealthSnapshot();
    if (snap.degraded && !snowlumaHealth.degraded) {
      snowlumaHealth.degraded = true;
      snowlumaHealth.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康：${snap.hint}`);
      log('   这不是桥接的问题：桥接没有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 里搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && snowlumaHealth.degraded) {
      snowlumaHealth.degraded = false;
      snowlumaHealth.reason = '';
      log('✅ SnowLuma 上游已恢复正常（good≠false 且事件包在流动）');
    }
  }

  /**
   * 问一次 SnowLuma 的 `get_status`：账号在不在线、它自评的接收链路是否健康。
   *
   * ⚠️ 必须用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    从它身上取 good 会永远拿到 undefined（而且不会报错，见上方长注释）。
   *    这里只是**兜底轮询**：主路径是每 30 秒一次的心跳（免费，见 onEvent）。
   */
  async function pollSnowlumaStatus() {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    try {
      const res = await fetch(`${httpUrl}/get_status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok') {
        snowlumaHealth.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
      } else {
        noteReceiveHealth(body.data?.good, 'get_status');
        if (typeof body.data?.online === 'boolean') snowlumaHealth.accountOnline = body.data.online;
      }
    } catch (error) {
      snowlumaHealth.goodError = error?.message ?? String(error);
    }
    snowlumaHealth.goodCheckedAt = Date.now();
    reportSnowlumaHealth();
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延后一点，避免与启动时的连接/自愈抢时序
    setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 边沿告警的兜底心跳：主信号（心跳 status.good）到达时会立刻评估，这里只防"心跳也没了"
    setInterval(reportSnowlumaHealth, 30_000);
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  // 下载任务记账（/api/download/*）：内存态就够，重启丢失不影响文件本身
  const downloadJobs = [];

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    // 控制台鉴权：优先用 config.consoleToken，未配置则自动生成并持久化，不再默认无鉴权。
    // 使用 let 以便控制台内手动修改令牌后热更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    // 令牌必须非空才继续。下面鉴权处原来的写法是「令牌为空 ⇒ return true（放行）」，
    // 注释写着"启动时已自动生成并持久化"—— 等于承认那一行不可达，可它是一条**失败开放**的分支：
    // 一旦真的空了（写盘异常被吞、以后新增"关闭鉴权"之类的配置），控制台上那些
    // 改配置 / 发消息 / 读聊天记录的接口会变成完全免鉴权，而 Host 白名单只挡跨机访问、
    // 挡不住本机进程。这里改成失败关闭：宁可启动时报错，也不要静默开着一个无鉴权的管理 API。
    if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
    if (!tokenValid && configuredToken) log(`控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌`);
    if (!configuredToken) log('控制台未配置 consoleToken，已自动生成并保存到 state/console-token');
    // 二代会话级隔离：MCP 工具调用时若带 x-agent-token，则必须匹配该会话的 agentToken。
    // 控制台/管理端请求不带此头，仍走 consoleToken 管理通道。
    //
    // 定长比较：会话令牌同样是凭据，`===` 会在首个不同字符处短路，本机进程理论上
    // 可用响应时延逐字节试探。与控制台令牌（见下方 timingSafeEqual）保持一致。
    const tokenEq = (a, b) => {
      if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
      const x = Buffer.from(a, 'utf8');
      const y = Buffer.from(b, 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    /**
     * 这个令牌能不能动这个会话：基础 token 与两枚记忆槽 token 都算（见 slotTokenOf）。
     * 槽 token 的权限面和基础 token 一样（都只能动自己这个会话），所以这里不区分用途。
     */
    const convTokenOk = (st, token) => {
      if (!st || !st.agentToken || typeof token !== 'string' || !token) return false;
      if (tokenEq(token, st.agentToken)) return true;
      return tokenEq(token, slotTokenOf(st.agentToken, 'owner')) || tokenEq(token, slotTokenOf(st.agentToken, 'guest'));
    };
    const agentTokenOk = (key, token) => {
      const canonical = canonicalV2Key(key);
      return convTokenOk(socialV2.conversations.get(canonical ?? key), token);
    };
    /**
     * 这枚令牌属于哪个记忆槽：'' = 不是槽令牌（基础 token / 控制台 / 没带）。
     * 记忆分槽全靠它，不靠模型自报 —— 模型会忘，token 不会。
     */
    const slotScopeOfToken = (key, token) => {
      const canonical = canonicalV2Key(key);
      const st = socialV2.conversations.get(canonical ?? key);
      if (!st || !st.agentToken || typeof token !== 'string' || !token) return '';
      if (tokenEq(token, slotTokenOf(st.agentToken, 'owner'))) return 'owner';
      if (tokenEq(token, slotTokenOf(st.agentToken, 'guest'))) return 'guest';
      return '';
    };
    /**
     * 记忆端点该读写哪一槽。
     *
     * 判别顺序刻意是「先看有没有 agent 令牌」：
     *  - 有 agent 令牌（MCP 工具 / 智能体调用）→ **只认令牌派生的槽**，显式 scope 一律忽略。
     *    否则群友槽那一路只要在 body 里写 scope=owner 就能读写管理员记忆，串味等于没修。
     *  - 没有 agent 令牌（控制台运维通道，凭 consoleToken）→ 认显式 scope，缺省 guest。
     * 兜底 guest 的理由：群聊里绝大多数写入来自群友那一路，且旧数据迁移的落点也是 guest。
     */
    const memoryScopeFor = (key, token, explicit) => {
      // 【单槽 2026-10-29】一个会话只留一份轻量记忆：管理员桶/群友桶不再分家。
      // 群聊里主人和群友共用同一份上下文（这正是用户要的"只用一个槽"），旧数据都在 guest 桶。
      // 控制台运维仍可用 scope 显式选另一桶查旧账。
      const hasAgentToken = typeof token === 'string' && token.trim().length > 0;
      if (hasAgentToken) return 'guest';
      const want = String(explicit ?? '').trim().toLowerCase();
      if (want === 'owner' || want === 'guest') return want;
      return 'guest';
    };
    /**
     * 令牌是否匹配**任意**一个活跃二代会话。
     *
     * 用途是集中式纵深防御（见下方 x-agent-call 关卡）：各端点自己那套
     * `if (x-agent-token && !agentTokenOk(key, token))` 把关的是「这个令牌能不能动这个
     * 会话」；这里把关的是「这到底是不是一次智能体调用」。两层都需要，因为前者在
     * 端点漏写时会整个失效。
     */
    const isLiveAgentToken = (token) => {
      if (typeof token !== 'string' || !token) return false;
      for (const st of socialV2.conversations.values()) {
        if (convTokenOk(st, token)) return true;
      }
      return false;
    };
    // 二代会话工具必须仍命中当前模式的白名单/准入；避免白名单移除后旧 agentToken 继续读状态。
    const v2SessionAllowed = (key) => {
      if (!isSessionAllowedInCurrentMode(key)) return false;
      if (currentMode !== 'closed-agent') return true;
      const match = /^(group|private):(\d+)$/.exec(String(key));
      return !!match && allowed(match[1], match[2], cfg);
    };

    /**
     * 隐私分级：agent 调用时默认剥掉标识性字段（QQ 号、管理员身份）。
     *
     * 为什么：`userId` / `isOwner` 是**标识性信息** —— 模型拿到之后既能把它们写进别的
     * 会话，也能在群里报出来；而 agent 真正用到的场景很窄（主要是 `atUserId` 点名，
     * 那可以用群名片对应）。默认不给，需要时由 `socialV2.privacy.exposeUserId = true`
     * 显式打开；控制台（非 agent 调用）不受影响 —— 操作者本来就能看到这些。
     *
     * 递归处理：这些字段可能出现在嵌套结构里（members[].userId、消息详情里的 sender 等）。
     */
    const agentMemberView = (value, agentCall) => {
      if (!agentCall || cfg.socialV2?.privacy?.exposeUserId === true) return value;
      if (Array.isArray(value)) return value.map((item) => agentMemberView(item, true));
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => !['userId', 'user_id', 'isOwner'].includes(name))
          .map(([name, child]) => [name, agentMemberView(child, true)])
      );
    };

    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
        return;
      }
      const SECURITY_HEADERS = {
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      };
      const sendJson = (obj, status = 200, { safeError = false } = {}) => {
        // 内部异常只写本机日志；上游错误和文件系统错误可能含路径、响应体或堆栈。
        if (status >= 500 && obj?.ok === false && !safeError) {
          log(`控制台请求失败 ${req.method} ${url.pathname}:`, obj.error);
          obj = {
            ok: false, error: '操作失败，请查看本机 state/bridge.log 排查。',
            ...(obj.status ? { status: obj.status } : {})
          };
        }
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      const readBody = () => new Promise((resolve, reject) => {
        const MAX_BODY_BYTES = 1_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(val);
        };
        // 提前按 Content-Length 拒绝超限请求体
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '请求体过大（超过 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '请求体过大（超过 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks).toString('utf8');
          if (!data.trim()) { done({}); return; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail(400, '请求体必须是 JSON 对象');
            return;
          }
          done(parsed);
        });
        // 请求体超限/连接异常时也要结束等待，避免 handler 悬挂
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      // 浏览器会自动请求 /favicon.ico，且**不带控制台令牌**。若让它落到下面的鉴权分支，
      // 每次打开控制台都会在 DevTools 里留一条 401 噪音（离线预览 fixture 早已用 204 处理，
      // 真实服务端此前与自己的 fixture 行为不一致）。这里在任何鉴权之前直接 204 收掉。
      if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/apple-touch-icon.png')) {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }
      // Host 头校验（DNS rebinding 硬化）：控制台只监听 127.0.0.1，因此合法请求的 Host
      // 只可能是 127.0.0.1 / localhost / [::1] 加本端口。攻击者用一个 TTL=0 的域名解析到
      // 127.0.0.1 时，浏览器会把 evil.com:3100 当作同源，Origin 校验随之失效；卡住 Host
      // 这一层后，这类请求在进入任何业务分支之前就被拒掉。
      // 反代/端口转发场景会被一并拒绝——这是有意的（要远程访问请用 SSH 隧道并自行承担）。
      const hostHeader = String(req.headers.host ?? '');
      // 用**实际绑定端口**而不是配置值：测试夹具用 consolePort: 0 让系统分配端口，
      // 配置里那个 0 不是请求里的 Host 端口。请求必然发生在 listen 之后，所以这里拿得到。
      const boundPort = server.address()?.port ?? port;
      const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
      if (!allowedHosts.includes(hostHeader.toLowerCase())) {
        sendJson({ ok: false, error: `Host 头不被允许（${hostHeader || '缺失'}）：控制台只接受本机回环访问` }, 403);
        return;
      }
      // 控制台鉴权：所有请求需带 x-console-token 或 ?token=
      // 定长比较：`!==` 会在第一个不同的字符处短路，理论上可被本机进程用响应时延逐字节试探。
      // 令牌是 192 bit 随机值且只监听回环，所以这是纵深防御而非在野漏洞。
      const suppliedToken = String(url.searchParams.get('token') ?? req.headers['x-console-token'] ?? '');
      const tokenMatches = (() => {
        if (!consoleToken) return false; // 上面已拒绝空令牌；真出现也只许失败关闭，绝不 return true
        const a = Buffer.from(suppliedToken, 'utf8');
        const b = Buffer.from(consoleToken, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
      })();
      if (consoleToken && !tokenMatches) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end('<!doctype html><meta charset="utf-8"><title>需要令牌</title><script>const t=prompt(\'请输入控制台访问令牌\');if(t)location.href=\'/?token=\'+encodeURIComponent(t);</script>');
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      // 智能体调用隔离（集中关卡）。
      //
      // 背景：控制台令牌是「管理端全权」，会话令牌是「只能动自己这个会话」。MCP 工具进程
      // 两者都持有，所以「这次请求到底是智能体发的还是管理端发的」必须由请求自己声明。
      // 各端点用 `if (x-agent-token && !agentTokenOk(...))` 做会话绑定校验，但那个写法在
      // **头缺失时整条跳过** —— 而头缺失恰恰是模型没传 token 时的自然结果
      // （旧版 mcp-snowluma-safe.js 用 `...(token ? {...} : {})` 直接省略了这个头）。
      // 于是「漏传令牌」不是被拒绝，而是**升级成控制台全权**：典型的 confused deputy。
      //
      // 现在 MCP 端一律带上 x-agent-call: 1；带了令牌就必须命中某个活跃会话，
      // 端点自己漏写校验也不会退回管理端。
      //
      // 但「没带令牌」的智能体调用不能一律拒绝：closed-agent（管理员私聊）模式下模型
      // 本来就**没有**会话令牌（令牌只在 reserved2 的唤醒提示里下发），而 qq_send_group_message
      // / qq_list_groups 等工具必须在这个模式里可用（工具描述写的也是"closed-agent 模式不需要"）。
      // 这些端点各自按模式判定（/api/send/* 只在 closed-agent 放行；/api/images/* 在 reserved2
      // 强制要令牌；/api/status 对智能体调用只回最小对象），所以这里把「无令牌智能体调用」
      // 限制到这条非 v2 会话面；整个 /api/socialV2/ 前缀一概不放——那里的 token 校验全是
      // `if (x-agent-token && …)`，放进来就等于退化成管理端全权（confused deputy）。
      if (req.headers['x-agent-call'] !== undefined) {
        const agentToken = req.headers['x-agent-token'];
        const hasToken = typeof agentToken === 'string' && agentToken !== '';
        const tokenOk = hasToken && isLiveAgentToken(agentToken);
        // 令牌无效或没带时不再一律 403：她的不少工具（读网页/看视频/查 LoRA/写学习笔记、
        // 读消息与贴纸）token 本来就是可选项，模型经常不传，早先这里直接把整轮工具调用
        // 打死成「未授权：该接口的智能体调用必须携带有效的会话令牌」。
        // 改按端点白名单判定：只放「只读」与「她自己的状态/记忆」，发送类、重置、
        // 改配置、召回别人的消息一概仍必须要有效令牌。
        //
        // 2026-11-01 上游同步后的收紧（R1 / #114）：**/api/socialV2/ 一律不放**。
        // 上游把 v2 面的令牌改成「唤醒提示里下发」，closed-agent 也单独发一枚媒体令牌
        // （#90），所以「没带令牌」不再是常态，而是漏传 —— 漏传时这里的 403 会把原因
        // 直接告诉她，比放开成管理端全权安全得多（放开的实质是 confused deputy：
        // 任何本机进程只要塞个 x-agent-call 头就能读到所有会话的正文/记忆）。
        if (!tokenOk) {
          const agentOpenPaths = [
            '/api/status',
            '/api/web/read',
            '/api/web/browse',
            '/api/media/',
            '/api/loras/',
            '/api/download/',
            '/api/study/',
            // 2026-10-31 同批修复：ASMR 学语气 + 语音转文字也是她自己的只读面，
            // 没带令牌（模型常忘传）时不该被一起打死。
            '/api/asmr/',
            '/api/voice/listen'
          ];
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || agentOpenPaths.some((p) => (p.endsWith('/') ? url.pathname.startsWith(p) : url.pathname === p));
          if (!tokenlessAgentAllowed) {
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' }, 403);
            return;
          }
        }
      }
      // CSRF 防护：所有写操作必须是 application/json，且（若带 Origin）必须来自本机页面。
      // 默认未配 consoleToken 时，这可阻止任意网页用表单/跨站请求触发
      // /api/restart、/api/workspace/reset、/api/role 等破坏性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin) {
          let originHost = '';
          try { originHost = new URL(String(origin)).host; } catch {}
          if (![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(originHost)) {
            sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
            return;
          }
        }
      }
      try {
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验
        const closedAgentMedia = currentMode === 'closed-agent' && [
          '/api/socialV2/sticker-list', '/api/socialV2/sticker-image',
          '/api/socialV2/send-sticker', '/api/socialV2/self-image'
        ].includes(url.pathname);
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (!closedAgentMedia && socialV2.paused && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (!closedAgentMedia && cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 模式隔离：带 agent token 的 v2 接口只允许在 reserved2 模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2' && !closedAgentMedia) {
          sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        const adminOnlyV2Paths = ['/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt'];
        if (req.headers['x-agent-token'] && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (req.headers['x-agent-token'] && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (req.headers['x-agent-token']) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            // 2026-10-29 修复：网页正文读取(qq_read_page) / 刷站(qq_browse) / 视频抽帧(qq_watch_video) 的前缀
            // 原来只写在"没带 agent token"的 agentOpenPaths 里，带了令牌反而落在白名单外 ——
            // 于是 qq_read_page 3/3、qq_watch_video 3/3 全部 403「该接口仅控制台可用」。
            || url.pathname.startsWith('/api/web/')
            || url.pathname.startsWith('/api/media/')
            // 认图/认人（Yandex + Google Lens 反查）与 X 搜索：她靠这两个才知道群里那张图是谁，
            // 之前漏在白名单外，MCP 的 qq_image_lookup / qq_x_search 一律 403「该接口仅控制台可用」。
            || url.pathname === '/api/image/lookup'
            || url.pathname === '/api/x/search'
            // LoRA 清单是只读的公开信息（文件名/底座/训练标签），AI 需要它才知道能画哪些角色
            || url.pathname === '/api/loras/list'
            // 模型下载（只允许写进 ComfyUI models/<类型>/，白名单在 /api/download/start 里校验）
            || url.pathname.startsWith('/api/download/')
            // ASMR 学语气（搜作品 / 列音轨 / 学模板 / 看模板）与语音转文字：全是她自己要用、
            // 且不涉及往任何会话发送的只读面。2026-10-31 修：原来漏在这里，MCP 带 agent token
            // 调进来一律 403「该接口仅控制台可用」，表现就是「ASMR 用不了」。
            || url.pathname.startsWith('/api/asmr/')
            || url.pathname === '/api/voice/listen'
            || url.pathname === '/api/authorize/read';
          if (!agentAllowed) {
            sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
            return;
          }
        }
        // 只读降级：黑话库/表情库在启动时加载失败时，写接口必须**明确失败**。
        // 旧行为是 save 函数里只打一行日志就 return，而接口照样回 {ok:true}：
        // 控制台显示"✅ 已保存"，实际只改在内存里，重启后全部消失。
        if (req.method !== 'GET') {
          const readonlyStore = (!slangStoreWritable && (url.pathname === '/api/slang'
            || url.pathname === '/api/slang/clear'
            || url.pathname === '/api/slang/extract'
            || url.pathname === '/api/slang/research'
            || url.pathname.startsWith('/api/slang/batch-')
            || url.pathname === '/api/socialV2/slang/submit')) ? '黑话库'
            : (!stickerStoreWritable && (url.pathname === '/api/stickers/sync'
              || url.pathname === '/api/stickers/note'
              || url.pathname === '/api/stickers/remark'
              || url.pathname === '/api/socialV2/sticker-note'
              || url.pathname === '/api/socialV2/sticker-remark'
              || url.pathname === '/api/socialV2/collect-sticker')) ? '表情库'
              : '';
          if (readonlyStore) {
            sendJson({ ok: false, error: `${readonlyStore}处于只读降级状态（启动时加载失败，未覆盖原文件），本次修改不会落盘；请修复 state/ 下的对应文件后重启桥接` }, 503, { safeError: true });
            return;
          }
        }
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          try {
            res.end(fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8'));
          } catch {
            res.end('控制台页面缺失：qq-bridge/public/console.html');
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/status') {
          const rs = readRoleState();
          // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
          // activity 是**全局**收发摘要（含其它群的发言片段与告警），ownerQQ/白名单属于管理信息，
          // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
          // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
          // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
          // —— ownerQQ / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
          // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
          if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
            sendJson({
              mode: currentMode,
              role: rs.role ?? null,
              roleMode: rs.mode ?? 'active',
              dshReady,
              socialV2Paused: socialV2.paused,
            });
            return;
          }
          sendJson({
            mode: currentMode,
            closedAgentPreset,
            role: rs.role ?? null,
            roleMode: rs.mode ?? 'active',
            dshReady,
            ownerQQ: cfg.ownerQQ ?? null,
            allowGroups: cfg.allow?.groups ?? [],
            allowPrivate: cfg.allow?.private ?? [],
            socialV2Paused: socialV2.paused,
            // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
            // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
            snowluma: snowlumaHealthSnapshot(),
            activity: readActivityTail(100)
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/presets') {
          let presets = [];
          try {
            const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
            presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
          } catch {}
          sendJson({ presets });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/mode') {
          const body = await readBody();
          // 规范名与历史名都接受，落盘的始终是内部拼写（见 MODE_INPUT_ALIASES）。
          const requestedMode = normalizeModeInput(body.mode);
          if (!requestedMode) {
            sendJson({ ok: false, error: `mode 必须是 ${VALID_MODES.join(' / ')}（simulation 为 reserved2 的规范名）` }, 400);
            return;
          }
          const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
          const next = {
            mode: requestedMode,
            // 未显式传 preset 时保留原值；原值也没有就留空（= 用 DSH 默认 preset）。
            ...(body.closedAgentPreset !== undefined
              ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
              : { closedAgentPreset: String(existing.closedAgentPreset ?? '') })
          };
          atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
          // 用字符串判断而非真值判断：空串是「显式清空 preset」，也要生效。
          closedAgentPreset = next.closedAgentPreset;
          // 写穿到 DSH 设置。refreshMode() 每 5 秒跑一次且以 DSH 的值为准（插件的 base 保证
          // 该命名空间永远有值），所以只写本地 state/mode.json 会在下一次轮询时被静默回滚。
          // 写穿的是**内部拼写**（`simulation` 会写成 `reserved2`）：DSH 里那份值会被 refreshMode
          // 读回来当 `currentMode` 用，存规范名会让下游那些 `=== 'reserved2'` 判断失效。
          let dshSynced = false;
          try {
            // unwrap() 在 result.ok 为 false 时直接抛错，所以能执行到下一行即代表写穿已成功
            // （不要在这里再判断 updated?.ok —— 解包后的值恒为真，那样的分支是死代码）。
            unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
            dshSynced = true;
          } catch (error) {
            log(`控制台：模式写穿 DSH 设置失败（${error?.message ?? error}）；本次仅写本地，下次 DSH 轮询会覆盖回滚`);
          }
          // 下面这两个判断比较的是「模式真的变了吗」。必须用归一后的值：拿 `body.mode` 比，
          // 把 `simulation` 与 `reserved2` 当成两种模式，会在模式其实没变时清掉二代定时器与排队投递。
          if (currentMode === 'reserved' && requestedMode !== 'reserved') {
            cleanupSocialForModeChange();
            log('控制台：模式离开一代仿真模式，清理社交状态');
          }
          if (currentMode === 'reserved2' && requestedMode !== 'reserved2') {
            clearAllSocialV2Timers();
            drainAllPromptQueues('模式切换，已取消排队中的投递');
            log('控制台：模式离开二代仿真模式，清理 reserved2 定时器与排队投递');
          }
          currentMode = requestedMode;
          lastMode = requestedMode;
          reconcileSessionPolicies();
          if (requestedMode === 'reserved2') {
            for (const key of socialV2.conversations.keys()) {
              setupSleepTimerV2(key);
              scheduleProactiveCheckV2(key);
            }
            log('控制台：模式进入二代仿真模式，重建有限睡眠定时器');
          }
          log(`控制台：模式已设置为 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [仅本地，DSH 未同步]'}`);
          sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role') {
          const body = await readBody();
          const rs = readRoleState();
          if (body.role && typeof body.role === 'string') {
            const name = sanitizeRoleName(body.role);
            if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
              sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
              return;
            }
            writeRoleState(name, rs.mode);
            log(`控制台：角色已设置为 ${name}`);
            sendJson({ ok: true, role: name });
          } else {
            writeRoleState(null, rs.mode);
            log('控制台：角色已清除');
            sendJson({ ok: true, role: null });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/role-mode') {
          const body = await readBody();
          const rs = readRoleState();
          const mode = body.mode === 'silent' ? 'silent' : 'active';
          writeRoleState(rs.role, mode);
          log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
          sendJson({ ok: true, roleMode: mode });
          return;
        }
        // ── 人格管理 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/roles') {
          const rs = readRoleState();
          const summaries = roleSummaries();
          sendJson({
            // roles 保持「人格名字符串数组」的既有契约（scripts/test-console.mjs 等调用方依赖它）；
            // 富信息放在 summaries 里，新老调用方互不影响。
            roles: summaries.map((role) => role.name),
            summaries,
            current: rs.role ?? null,
            limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: roleInjectMaxChars },
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/roles/content') {
          let name;
          try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          const content = readRoleContent(name);
          sendJson({
            ok: true,
            name,
            content,
            chars: content.length,
            bytes: Buffer.byteLength(content, 'utf8'),
            warnings: roleWarnings(content),
            limits: { injectMaxChars: roleInjectMaxChars },
            stats: roleCharStats(content),
            // 每个小节在各模式下是否会被注入，供控制台预览「这条规则到底生不生效」
            sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
          const body = await readBody();
          const next = applyRoleInjectLimit(body.maxInjectChars);
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.role = { ...(file.role ?? {}), maxInjectChars: next };
          atomicWriteJson(configFile, file);
          cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
          roleInjectMaxChars = next;
          log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
          sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/create') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
          writeRoleContent(name, content);
          log(`控制台：创建人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/update') {
          const body = await readBody();
          let name; let content;
          try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          writeRoleContent(name, content);
          log(`控制台：更新人格「${name}」（${content.length} 字符）`);
          sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
          const body = await readBody();
          let from; let to;
          try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
          catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
          if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
          if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
          fs.renameSync(roleFilePath(from), roleFilePath(to));
          const rs = readRoleState();
          const switched = rs.role === from;
          if (switched) writeRoleState(to, rs.mode);
          log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
          sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
          const body = await readBody();
          let name;
          try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
          if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
          fs.rmSync(roleFilePath(name));
          const rs = readRoleState();
          const cleared = rs.role === name;
          if (cleared) writeRoleState(null, rs.mode);
          log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
          sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
          return;
        }

        // ── 仿真提示词（一代 / 二代各自的预设内置提示词）──────────────────────
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const { prefix } = readPresetPromptText(preset);
            sendJson({
              ok: true,
              content: prefix,
              chars: prefix.length,
              bytes: Buffer.byteLength(prefix, 'utf8'),
              warnings: presetPromptWarnings(prefix),
              status: presetStatus(preset),
              presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
            });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: presetStatus(preset) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          let nextText;
          try {
            const { text, prefix } = readPresetPromptText(preset);
            // 内容没变就不要写：写回会把折叠块规整成字面量块（值不变但排版变化），
            // 让一次"打开又保存"把整个提示词块变成全删全加的 diff，失去可复审性。
            const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
            if (normalized === prefix) {
              const sync = syncInstalledPreset(preset);
              sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: sync.synced, requiresRestart: sync.changed, status: presetStatus(preset) });
              return;
            }
            nextText = renderPresetPromptYaml(text, body.content, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '校验失败' }, 400);
            return;
          }
          const warnings = presetPromptWarnings(body.content);
          let sourceBackup = null;
          try {
            sourceBackup = backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), nextText);
            // 同步到 DSH 实际读取的安装目录。
            // 注意：安装副本**不做仓库内备份**——它的内容与刚写好的源文件一致，
            // 备份它等于把含本机绝对路径的快照塞进仓库工作区，没有额外价值。
            syncInstalledPreset(preset);
          } catch (error) {
            // 尽力回滚源文件，避免留下半截状态
            if (sourceBackup && fs.existsSync(sourceBackup)) {
              try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch {}
            }
            sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
            return;
          }
          log(`控制台：${preset} 仿真提示词已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 条警告` : ''}；需重启 DSH 生效`);
          sendJson({
            ok: true,
            chars: String(body.content ?? '').length,
            warnings,
            synced: fs.existsSync(installedPresetYaml(preset)),
            requiresRestart: true,
            status: presetStatus(preset),
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt/backups') {
          const preset = knownPresetName(url.searchParams.get('preset'));
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            sendJson({ ok: true, backups: listPresetBackups(preset) });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '读取备份失败' }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt/restore') {
          const body = await readBody();
          const preset = knownPresetName(body.preset);
          if (!preset) { sendJson({ ok: false, error: `未知预设（只支持 ${Object.values(PRESET_NAMES).join(' / ')}）` }, 400); return; }
          try {
            const requested = String(body.file ?? '').trim();
            const candidates = listPresetBackups(preset).map((b) => b.file);
            const target = requested || candidates[0];
            // 只允许还原本预设目录下的备份文件，拒绝任何路径穿越
            if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return; }
            const backupPath = path.join(PRESET_BACKUP_DIR, target);
            const restored = fs.readFileSync(backupPath, 'utf8');
            const restoredPrefix = extractPresetPrefix(restored);
            if (restoredPrefix === null) { sendJson({ ok: false, error: '备份内容不是有效的预设文件' }, 400); return; }
            // 还原路径必须与保存路径同样严格：旧备份可能来自安全基线加入之前，
            // 直接还原会把弱化版提示词（缺「你没有本地工具」等不变量）写回去。
            // 不变量清单**按预设取**：一代本来就没有「你没有本地工具」这类工具面表述。
            const blockers = presetPromptBlockers(restoredPrefix, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
            if (blockers.length) {
              sendJson({ ok: false, error: `该备份不满足当前的安全不变量，拒绝还原：${blockers.join('；')}` }, 400);
              return;
            }
            backupPresetFile(preset);
            atomicWriteText(presetSourceYaml(preset), restored);
            syncInstalledPreset(preset);
            log(`控制台：${preset} 仿真提示词已还原自备份 ${target}；需重启 DSH 生效`);
            sendJson({ ok: true, restoredFrom: target, requiresRestart: true });
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
          }
          return;
        }

        // ── 黑话库管理 ──────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/slang') {
          const status = url.searchParams.get('status') || '';
          const list = status ? slangEntries.filter((e) => e.status === status) : slangEntries;
          sendJson({ entries: list, config: cfg.slang, writable: slangStoreWritable });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang') {
          const body = await readBody();
          const content = String(body.content ?? '').trim();
          if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
          if (slangEntries.some((e) => e.content === content && normalizeSlangScope(e.scope) === 'global')) { sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400); return; }
          const entry = createSlangEntry({
            content,
            meaning: String(body.meaning ?? '').trim(),
            usage: String(body.usage ?? '').trim(),
            example: String(body.example ?? '').trim(),
            risk: String(body.risk ?? '').trim(),
            sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
            status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
            source: 'manual',
            evidence: Array.isArray(body.evidence) ? body.evidence : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          log(`控制台：新增黑话「${content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
          const body = await readBody();
          const status = String(body.status ?? '').trim();
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
            return;
          }
          let removedCount = 0;
          if (status) {
            removedCount = slangEntries.filter((e) => e.status === status).length;
            slangEntries = slangEntries.filter((e) => e.status !== status);
          } else {
            removedCount = slangEntries.length;
            slangEntries = [];
            // 清空所有时同步清掉待提取窗口和冷却，避免“删了又回来”
            slangWindows.clear();
            slangExtractionCooldowns.clear();
            slangSubmitTimes.clear();
            slangResearchingIds.clear();
          }
          saveSlangStore();
          log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          const status = String(body.status ?? '').trim();
          if (ids.length) {
            const idSet = new Set(ids);
            const before = slangEntries.length;
            slangEntries = slangEntries.filter((e) => !idSet.has(e.id));
            const removedCount = before - slangEntries.length;
            if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return; }
            saveSlangStore();
            log(`控制台：批量删除黑话 ${removedCount} 条`);
            sendJson({ ok: true, removedCount });
            return;
          }
          if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
            sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
            return;
          }
          if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return; }
          const removedCount = slangEntries.filter((e) => e.status === status).length;
          slangEntries = slangEntries.filter((e) => e.status !== status);
          saveSlangStore();
          log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
          sendJson({ ok: true, removedCount });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return; }
          let confirmedCount = 0;
          let skippedCount = 0;
          const skipped = [];
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
            const entry = slangEntries[idx];
            if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
            if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
            entry.status = SLANG_STATUS.CONFIRMED;
            entry.updatedAt = new Date().toISOString();
            confirmedCount++;
          }
          if (confirmedCount) saveSlangStore();
          log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
          sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
          if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return; }
          let rejectedCount = 0;
          for (const id of ids) {
            const idx = slangEntries.findIndex((e) => e.id === id);
            if (idx < 0) continue;
            const entry = slangEntries[idx];
            if (entry.status === SLANG_STATUS.REJECTED) continue;
            entry.status = SLANG_STATUS.REJECTED;
            entry.updatedAt = new Date().toISOString();
            rejectedCount++;
          }
          if (rejectedCount) saveSlangStore();
          log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
          sendJson({ ok: true, rejectedCount });
          return;
        }
        const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
        if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const body = await readBody();
          const entry = { ...slangEntries[idx] };
          if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
          if (body.content !== undefined && slangEntries.some((e) => e.id !== id && e.content === entry.content
              && normalizeSlangScope(e.scope) === normalizeSlangScope(entry.scope))) {
            sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
            return;
          }
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
          if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
          entry.updatedAt = new Date().toISOString();
          slangEntries[idx] = entry;
          saveSlangStore();
          log(`控制台：更新黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const body = await readBody();
          const entry = slangEntries[idx];
          if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
          if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
          if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
          if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
          if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
          if (!entry.meaning) {
            sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
            return;
          }
          entry.status = SLANG_STATUS.CONFIRMED;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制台：确认黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const entry = slangEntries[idx];
          entry.status = SLANG_STATUS.REJECTED;
          entry.updatedAt = new Date().toISOString();
          saveSlangStore();
          log(`控制台：拒绝黑话「${entry.content}」`);
          sendJson({ ok: true, entry });
          return;
        }
        if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
          const id = slangMatch[1];
          const idx = slangEntries.findIndex((e) => e.id === id);
          if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
          const [removed] = slangEntries.splice(idx, 1);
          saveSlangStore();
          log(`控制台：删除黑话「${removed.content}」`);
          sendJson({ ok: true, removed });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (key && slangWindows.has(key)) {
            queueSlangTask(() => runSlangExtraction(key));
            sendJson({ ok: true, key });
          } else {
            const firstKey = slangWindows.keys().next().value;
            if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return; }
            queueSlangTask(() => runSlangExtraction(firstKey));
            sendJson({ ok: true, key: firstKey });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/research') {
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
          const body = await readBody();
          const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
          const candidates = ids.length
            ? slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
            : slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
          if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return; }
          queueSlangTask(() => runSlangResearch(candidates));
          sendJson({ ok: true, count: candidates.length });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/slang/config') {
          const body = await readBody();
          const oldPreset = cfg.slang?.learnerPreset;
          const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const merged = { ...(file.slang ?? {}), ...body };
          if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
          else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
          if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
          if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
          if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
          if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
          if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
          if (body.inferenceThresholds !== undefined) {
            const raw = Array.isArray(body.inferenceThresholds)
              ? body.inferenceThresholds
              : String(body.inferenceThresholds).split(/[,，\s]+/);
            merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
            if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
          }
          file.slang = merged;
          atomicWriteJson(configFile, file);
          cfg.slang = { ...cfg.slang, ...merged };
          if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
            invalidateSlangLearnerSession();
            log('黑话学习 preset 已变更，已重置学习会话');
          } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
            invalidateSlangLearnerSession();
            log('黑话学习工作区名已变更，已重置学习会话');
          }
          log('控制台：黑话系统配置已更新');
          sendJson({ ok: true, config: cfg.slang });
          return;
        }
        // ── 会话查看 ──────────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/sessions') {
          // 槽位一眼分清：同一个群有「管理员槽」（群号本身）和「群友槽」（群号.guest），
          // 只给 key 的话两边都长一样，看不出哪个跑的是哪份人格。
          let injected = {};
          try { injected = readJsonSafe(path.join(STATE_DIR, 'role-injected.json'), {}) || {}; } catch {}
          const list = [];
          for (const [key, sessionId] of Object.entries(state.sessions)) {
            const isPrivate = key.startsWith('private:');
            const slot = key.endsWith(STUDY_SLOT_SUFFIX) ? 'study'
              : key.endsWith(GUEST_SLOT_SUFFIX) ? 'guest'
              : isPrivate ? 'private' : 'owner';
            // 【单槽 2026-10-29】群里只有一个槽，标签不再分管理员/群友。
            const slotLabel = slot === 'study' ? '自习槽'
              : slot === 'guest' ? '群友槽'
              : slot === 'owner' ? '群聊' : '私聊';
            list.push({
              key,
              sessionId,
              owner: key === `private:${String(cfg.ownerQQ ?? '')}`,
              baseKey: baseKeyOfConv(key),
              slot,
              slotLabel,
              role: typeof injected[key] === 'string' ? injected[key] : ''
            });
          }
          sendJson({ sessions: list });
          return;
        }
        // ── 挂起审批 / 提问 ───────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/pending') {
          const list = [];
          for (const [key, p] of pending.entries()) {
            list.push({
              key,
              kind: p.kind,
              sessionId: p.sessionId,
              ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
              ...(p.kind === 'question' ? { questions: p.questions } : {})
            });
          }
          sendJson({ pending: list });
          return;
        }
        // ── 白名单可视化编辑（写 config.json + 热更新内存） ───────────────────
        if (req.method === 'GET' && url.pathname === '/api/whitelist') {
          sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/whitelist') {
          const body = await readBody();
          const toNum = (arr) => Array.isArray(arr) ? [...new Set(arr.map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n)))] : undefined;
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 allow/deny/ownerQQ
          const file = readConfigObject(configFile);
          const allow = {
            private: toNum(body.allow?.private) ?? (file.allow?.private ?? []),
            groups: toNum(body.allow?.groups) ?? (file.allow?.groups ?? [])
          };
          const deny = {
            private: toNum(body.deny?.private) ?? (file.deny?.private ?? []),
            groups: toNum(body.deny?.groups) ?? (file.deny?.groups ?? [])
          };
          // 管理员 QQ 可在控制台输入；空值=清除管理员（fail-closed），非法值拒绝写入。
          let ownerQQ = cfg.ownerQQ ?? null;
          if (body.ownerQQ !== undefined) {
            try {
              ownerQQ = normalizeOwnerQQ(body.ownerQQ);
            } catch (error) {
              sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
              return;
            }
          }
          file.allow = allow;
          file.deny = deny;
          file.ownerQQ = ownerQQ;
          atomicWriteJson(configFile, file);
          cfg.allow = { private: allow.private, groups: allow.groups };
          cfg.deny = { private: deny.private, groups: deny.groups };
          cfg.ownerQQ = ownerQQ;
          reconcileSessionPolicies();
          log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
          sendJson({ ok: true, allow, deny, ownerQQ });
          return;
        }

        // ── DSH 模型与思考强度 ───────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/dsh/model') {
          const provider = String(cfg.dsh?.provider || 'deepseek-official');
          const model = String(cfg.dsh?.model || 'deepseek-flash');
          // 档位优先取 DSH 实际公布的能力（DSH 换档位词汇或换 provider 时自动跟随），失败退回内置白名单。
          let options = REASONING_EFFORT_OPTIONS.slice();
          let labels = {};
          let providerDefault = null;
          let catalogSource = 'fallback';
          try {
            if (!modelCatalogInFlight) {
              modelCatalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog')
                .finally(() => { modelCatalogInFlight = null; });
            }
            const catalog = unwrap(await modelCatalogInFlight, 'session.modelCatalog');
            const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
            const entry = (group?.models ?? []).find((m) => m?.id === model);
            const efforts = entry?.reasoning?.efforts ?? [];
            const advertised = efforts.map((e) => String(e?.id ?? '')).filter((id) => REASONING_EFFORT_OPTIONS.includes(id));
            if (advertised.length) {
              options = advertised;
              labels = Object.fromEntries(efforts.map((e) => [String(e.id), { name: e.name ?? '', description: e.description ?? '' }]));
              providerDefault = entry.reasoning.defaultEffort ?? null;
              catalogSource = 'dsh';
            }
          } catch (error) {
            // 同一条失败原因只记一次：控制台每次刷新都会打这条接口，否则日志会被刷爆。
            const reason = String(error?.message ?? error);
            if (!modelCatalogErrorLogged.has(reason)) {
              modelCatalogErrorLogged.add(reason);
              log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
            }
          }
          sendJson({
            provider,
            model,
            reasoningEffort: String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT),
            options,
            labels,
            default: REASONING_EFFORT_DEFAULT,
            providerDefault,
            catalogSource,
            // selectModel 会同时写会话级与 DSH 全局默认（~/.dsh/settings.yaml 的 agent-default-model），
            // 控制台要把这点明确告诉管理员，避免「只想调 QQ 助手却改了 Web GUI 新会话默认」的意外。
            globalSideEffect: true,
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/dsh/effort') {
          const body = await readBody();
          let effort;
          try { effort = normalizeReasoningEffort(body.reasoningEffort); }
          catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置损坏时直接 500，绝不回写（与白名单接口同语义）
          const file = readConfigObject(configFile);
          file.dsh = { ...(file.dsh ?? {}), reasoningEffort: effort };
          atomicWriteJson(configFile, file);
          cfg.dsh = { ...(cfg.dsh ?? {}), reasoningEffort: effort };
          // 递增代号：已在运行的会话在下一条消息会重新 selectModel（无需重启桥接或 DSH）
          modelSelectionEpoch += 1;
          log(`控制台：DSH 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
          sendJson({ ok: true, reasoningEffort: effort });
          return;
        }

        // ── 安全拦截通知设置 ─────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/security') {
          sendJson({
            security: cfg.security ?? { interceptNotify: true },
            // state/ 的 ACL 收紧结果：Windows 上改 ACL 需要管理员权限，未提权时会失败。
            // 控制台据此显示警告与可复制的命令（而不是让用户以为已经安全）。
            // 命令必须取自 state-acl 的**安全**版本：把 (OI)(CI) 授权和 /T 混在一句里
            // 会把子文件 DACL 清空，用户照抄就会把自己的 state/ 弄坏。
            stateDir: {
              hardened: stateDirHardened,
              path: STATE_DIR,
              manualCommand: process.platform === 'win32'
                ? manualDirCommand(STATE_DIR)
                : `chmod 700 "${STATE_DIR}"`
            }
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/security') {
          const body = await readBody();
          // 支持从控制台**重试**收紧 state/ 权限（用户在管理员终端里配好了权限/换了启动方式后）。
          if (body.rehardenStateDir === true) {
            stateDirHardened = null;
            hardenStateDirAcl();
            sendJson({ ok: stateDirHardened === true, hardened: stateDirHardened, path: STATE_DIR });
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          const next = { ...(file.security ?? {}), ...body };
          if (typeof next.interceptNotify === 'boolean') next.interceptNotify = next.interceptNotify;
          else if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
          file.security = next;
          atomicWriteJson(configFile, file);
          cfg.security = { ...(cfg.security ?? {}), ...next };
          log(`控制台：安全拦截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
          sendJson({ ok: true, security: cfg.security });
          return;
        }
        // ── 控制台访问令牌（可手动修改/生成随机） ─────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/token') {
          const body = await readBody();
          let newToken = String(body.token ?? '').trim();
          const generated = !newToken;
          if (generated) {
            newToken = crypto.randomBytes(24).toString('hex');
          }
          if (newToken.length < 16) {
            sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
            return;
          }
          if (newToken.length > 128) {
            sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
            return;
          }
          if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
            sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
            return;
          }
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // 手动令牌写入 config.json（用户可见、可再改）；随机令牌写入 state/console-token 并清空 config 中的手动值。
          file.consoleToken = generated ? '' : newToken;
          atomicWriteJson(configFile, file);
          cfg.consoleToken = generated ? '' : newToken;
          atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
          consoleToken = newToken;
          log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
          sendJson({ ok: true, token: newToken, generated });
          return;
        }
        // ── 测试发送消息（强制走白名单校验） ───────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/test-send') {
          const body = await readBody();
          const kind = body.kind === 'private' ? 'private' : 'group';
          const id = Number(body.id);
          const message = String(body.message ?? '').trim();
          if (!Number.isFinite(id) || id <= 0) { sendJson({ ok: false, error: '目标 id 无效' }, 400); return; }
          if (!message) { sendJson({ ok: false, error: '消息不能为空' }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          if (!allowed(kind, id, cfg)) { sendJson({ ok: false, error: `目标不在白名单内（${kind} ${id}），请先加入白名单` }, 403); return; }
          if (!modeAllowed(`${kind}:${id}`, kind, id, cfg, currentMode)) { sendJson({ ok: false, error: `当前模式（${currentMode}）不允许向 ${kind}:${id} 发送测试消息` }, 403); return; }
          try {
            const safeMessage = escapeCqText(redactKnownTokensOnly(message));
            const result = kind === 'private'
              ? await bot.sendPrivateMessage(id, text(safeMessage))
              : await bot.sendGroupMessage(id, text(safeMessage));
            log(`控制台：测试发送 ${kind}:${id} 成功`);
            sendJson({ ok: true, kind, id, message_id: result?.message_id ?? result });
          } catch (error) {
            sendJson({ ok: false, error: `发送失败: ${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/state') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const phase = body.phase;
          if (phase === 'active') {
            // 手动进入活跃：相当于第四种触发方式，之后按正常活跃流程跑
            enterActive(key);
            log(`控制台：手动将 ${key} 设为活跃`);
            sendJson({ ok: true, key, phase: 'active' });
          } else if (phase === 'idle') {
            leaveActive(key);
            log(`控制台：手动将 ${key} 设为观望`);
            sendJson({ ok: true, key, phase: 'idle' });
          } else {
            sendJson({ ok: false, error: 'phase 必须是 active 或 idle' }, 400);
          }
          return;
        }
        // ── 仿真群友模式（社交引擎）配置 ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/social') {
          const stats = {};
          for (const [k, e] of social.pendingSummaries.entries()) stats[k] = e.items.length;
          const states = {};
          const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
          for (const k of keys) {
            const st = social.states.get(k);
            states[k] = { phase: st?.phase ?? 'idle' };
          }
          sendJson({ config: cfg.social, pendingSummaries: stats, states });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 social
          const file = readConfigObject(configFile);
          const merged = { ...(file.social ?? {}), ...body };
          // 新分句逻辑不再使用旧字段：保存时统一清理，避免旧配置残留
          for (const k of ['burstProbability', 'burstMaxMessages', 'followUpEnabled', 'followUpProbability', 'followUpDelayMinMs', 'followUpDelayMaxMs', 'followUpCooldownMs']) {
            delete merged[k];
          }
          for (const k of ['triggerProbability', 'activeCheckMinMs', 'activeCheckMaxMs', 'activeReplyDelayMinMs', 'activeReplyDelayMaxMs', 'activeDurationMinMs', 'activeDurationMaxMs', 'idleWindowMs', 'idleRetryProbability', 'idleRetryWaitMs', 'proactiveIdleThresholdMs', 'proactiveCheckMinMs', 'proactiveCheckMaxMs', 'proactiveProbability', 'maxReplyChars', 'contextWindow', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) {
              const n = Number(merged[k]);
              if (Number.isFinite(n) && n >= 0) merged[k] = n;
            }
          }
          // 分条间隔 clamp 到非负
          for (const k of ['burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapMinMs', 'longGapMaxMs']) {
            if (merged[k] !== undefined) merged[k] = Math.max(0, Number(merged[k]) || 0);
          }
          // 概率字段 clamp 到 0~1
          for (const k of ['triggerProbability', 'idleRetryProbability', 'proactiveProbability', 'skipProbability', 'surrenderProbability', 'longGapProbability']) {
            if (merged[k] !== undefined) merged[k] = Math.min(1, Math.max(0, Number(merged[k])));
          }
          // contextWindow 限制 1~100
          if (merged.contextWindow !== undefined) {
            merged.contextWindow = Math.min(100, Math.max(1, Math.round(Number(merged.contextWindow))));
          }
          // 布尔字段
          for (const k of ['activeDurationEnabled', 'proactiveEnabled', 'burstEnabled']) {
            if (merged[k] !== undefined) merged[k] = Boolean(merged[k]);
          }
          // 范围字段保证 min <= max
          for (const [minK, maxK] of [['activeCheckMinMs', 'activeCheckMaxMs'], ['activeReplyDelayMinMs', 'activeReplyDelayMaxMs'], ['activeDurationMinMs', 'activeDurationMaxMs'], ['proactiveCheckMinMs', 'proactiveCheckMaxMs'], ['burstIntervalMinMs', 'burstIntervalMaxMs'], ['longGapMinMs', 'longGapMaxMs']]) {
            if (merged[minK] !== undefined && merged[maxK] !== undefined && Number(merged[minK]) > Number(merged[maxK])) {
              [merged[minK], merged[maxK]] = [merged[maxK], merged[minK]];
            }
          }
          if (Array.isArray(body.mustReplyKeywords)) merged.mustReplyKeywords = body.mustReplyKeywords.map(String);
          file.social = merged;
          atomicWriteJson(configFile, file);
          cfg.social = { ...cfg.social, ...merged };
          log('控制台：社交配置已更新');
          sendJson({ ok: true, config: cfg.social });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/social/flush') {
          const body = await readBody();
          await flushSummaries(body.key || null);
          sendJson({ ok: true });
          return;
        }
        // ── 后台控制端引导：向指定会话的 DSH agent 投递提醒 ──────────────────
        if (req.method === 'POST' && url.pathname === '/api/console/notify-ai') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const message = String(body.message ?? '').trim();
          if (!key || !message) {
            sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0) {
            sendJson({ ok: false, error: 'id 无效' }, 400);
            return;
          }
          if (!modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: `该会话不在当前模式（${currentMode}）允许范围内` }, 403);
            return;
          }
          if (!state.sessions[key] && !allowed(kind, id, cfg)) {
            sendJson({ ok: false, error: '该会话不在白名单内，且尚未创建' }, 403);
            return;
          }
          if (!dshReady) {
            sendJson({ ok: false, error: 'DSH 当前不可用，请稍后再试' }, 503, { safeError: true });
            return;
          }
          const isV2 = currentMode === 'reserved2';
          const roleState = readRoleState();
          // 角色卡按 injectEveryNWakes 的节奏注入：首次/换卡后全量，其余只给一行提醒。
          // 早期实现只给「角色名 + 请自行调用 qq_get_prompt」，实测模型几乎不会去调，人格卡等于没生效。
          const rolePick = roleForWake(key);
          if (roleState.role) log(`[role] 操作者提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${roleState.role}」`);
          const roleLine = roleState.role
            ? (rolePick.full
              ? `【当前角色】${roleState.role}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || '（角色卡为空，按仿真提示词行动）'}\n【角色卡结束】\n\n`
              : `${rolePick.text}\n\n`)
            : '';
          // 二代必须带会话令牌，否则 AI 调用任何 MCP 状态/发送工具都会被拒。
          let tokenLine = '';
          if (isV2) {
            const stV2 = getSocialV2State(key);
            // 控制台后台消息投的就是管理员槽（ensureSession(key) 用的是基础 key），令牌也给管理员槽那枚，
            // 她随后调 qq_memory_* 才会落到管理员那一份记忆里，而不是群友槽。
            const ownerSlotToken = slotTokenOf(stV2.agentToken, 'owner') || stV2.agentToken;
            tokenLine = `【会话令牌】${ownerSlotToken}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n`;
          }
          const promptText = `${roleLine}${tokenLine}【后台控制端提醒】（来自控制台/管理端，不是群友消息）\n${message}\n\n这是后台给你的引导或提醒，请据此调整你的行为。绝对不要复述、转发或原样发送这条后台提醒，也不要发送其中的会话令牌；它只用于你内部调整行为。${isV2 ? '当前是二代仿真模式：你的文本输出不会自动发送到 QQ；如果需要在群里发言，请使用发送工具（qq_send_message / qq_reply）。如果不需要发言，可以 qq_mark_read 或 qq_set_wake_config 收尾。' : '如果不需要在群里发言，请不要输出会发到 QQ 的内容。'}`;
          let sessionId = null;
          let popSilent = null;
          try {
            sessionId = await ensureSession(key);
            const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
            const arr = social.silentTurns.get(sessionId) ?? [];
            social.silentTurns.set(sessionId, [...arr, { id: silentId, ts: Date.now() }]);
            popSilent = () => {
              const list = social.silentTurns.get(sessionId) ?? [];
              const next = list.filter((x) => x.id !== silentId);
              if (next.length > 0) social.silentTurns.set(sessionId, next);
              else social.silentTurns.delete(sessionId);
            };
            const result = await deliverPrompt(key, promptText, { silent: true });
            if (result.ok) {
              log(`控制台：已向 ${key} 的 DSH 发送后台提醒`);
              appendActivity(`${key} 控制台后台提醒：${message.slice(0, 80)}`);
              sendJson({ ok: true, key, sessionId });
            } else {
              popSilent();
              sendJson({ ok: false, error: result.error || '投递失败' }, 500);
            }
          } catch (error) {
            if (popSilent) popSilent();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 二代仿真模式（reserved2）内部 Agent API ─────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/config') {
          sendJson({ ok: true, config: cfg.socialV2 ?? {} });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/config') {
          const body = await readBody();
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          // current 必须是「当前**生效**的 socialV2」，而不是文件里恰好写着的那一份。
          //
          // config.json 里没有 socialV2 段（或该段不是普通对象）时，旧写法 current={} 会让下面所有
          // `current.xxx ?? 默认` 的兜底全部落空，并把只剩本次提交字段的段落盘。最危险的一处是工具开关
          // 归一化：`typeof merged.tools[k] !== 'boolean'` 时写的是 `current.tools?.[k] !== false` ——
          // current 为空 → undefined !== false → true，于是**一次控制台保存就把默认关闭的
          // setStickerRemark / sendVoice 静默打开**（它们默认 false 是有意的：一个是风险操作，
          // 一个是需要先准备语音库的强表达）。cfg.socialV2 是「文件 + 默认值」深度合并后的运行时配置，
          // 用它兜底才和真正生效的设置一致（也就不会再出现"文件里没有 → 保存一次就变了"）。
          const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
            ? file.socialV2
            : null;
          const current = fileV2 ?? ((cfg.socialV2 && typeof cfg.socialV2 === 'object') ? cfg.socialV2 : {});
          const merged = { ...current, ...body };
          // 子对象必须是非 null 对象；null/数组/基本类型会覆盖默认值导致工具开关被绕过，这里直接保留当前值。
          for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context', 'voice']) {
            if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
              merged[sub] = current[sub] ?? {};
            }
          }
          // 可执行文件位置只接受本机配置/环境变量，HTTP 配置接口不能更换运行的程序。
          if (body.voice && typeof body.voice === 'object' && !Array.isArray(body.voice)) {
            if (Object.prototype.hasOwnProperty.call(body.voice, 'ffmpegPath')) {
              sendJson({ ok: false, error: 'ffmpegPath 只能在本机 config.json 或 FFMPEG_PATH 中配置' }, 400);
              return;
            }
            const currentVoice = cfg.socialV2?.voice ?? {};
            merged.voice = { ...currentVoice, ...body.voice, ffmpegPath: currentVoice.ffmpegPath ?? '' };
          }
          if (merged.autoReplyCheckMs !== undefined) {
            const n = Number(merged.autoReplyCheckMs);
            merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
          }
          // tools：只接受布尔开关
          const toolFlags = ['getPrompt', 'getUnread', 'getRecent', 'socialState', 'sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'recallMessage', 'waitMessages', 'feedback', 'getMyRecent', 'getMessageDetail', 'getActiveMembers', 'getGroupMembers', 'setWakeConfig', 'markRead', 'memory', 'slangQuery', 'slangSubmit', 'getImages', 'getForwardMsg', 'sendPoke', 'listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker', 'getSelfImage', 'sendVoice'];
          if (body.tools && typeof body.tools === 'object') {
            merged.tools = { ...(current.tools ?? {}), ...body.tools };
            for (const k of toolFlags) {
              if (typeof merged.tools[k] !== 'boolean') merged.tools[k] = current.tools?.[k] !== false;
            }
          }
          // wake：数值与字符串数组归一化
          if (body.wake && typeof body.wake === 'object') {
            merged.wake = { ...(current.wake ?? {}), ...body.wake };
            for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs']) {
              if (merged.wake[k] !== undefined) {
                const n = Number(merged.wake[k]);
                merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
                // 毫秒/次数类字段统一非负取整；概率字段单独 clamp。
                if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
              }
            }
            if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
            if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
            if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
            if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
            if (merged.wake.recommendedKeywords !== undefined) {
              merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
            }
            if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
            if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
          }
          // send：数值归一化
          if (body.send && typeof body.send === 'object') {
            merged.send = { ...(current.send ?? {}), ...body.send };
            for (const k of ['burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
              if (merged.send[k] !== undefined) {
                const n = Number(merged.send[k]);
                merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
                // 次数/毫秒/字符数统一非负取整；概率字段单独 clamp。
                if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
              }
            }
            if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
            if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
            if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
          }
          // wait：数值归一化
          if (body.wait && typeof body.wait === 'object') {
            merged.wait = { ...(current.wait ?? {}), ...body.wait };
            for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
              if (merged.wait[k] !== undefined) {
                const n = Number(merged.wait[k]);
                merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
              }
            }
          }
          // proactive：主动机会参数
          if (body.proactive && typeof body.proactive === 'object') {
            merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
            for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability']) {
              if (merged.proactive[k] !== undefined) {
                const n = Number(merged.proactive[k]);
                merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
                // 毫秒类字段统一非负取整；概率字段单独 clamp。
                if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
              }
            }
            if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
            if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
          }
          // sticker：表情包体系参数归一化
          if (body.sticker && typeof body.sticker === 'object') {
            merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
            if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
            for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
              if (merged.sticker[k] !== undefined) {
                const n = Number(merged.sticker[k]);
                merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
              }
            }
            if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
            if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
            if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
            if (body.sticker.collect && typeof body.sticker.collect === 'object') {
              merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
              if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
              for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
                if (merged.sticker.collect[k] !== undefined) {
                  const n = Number(merged.sticker.collect[k]);
                  merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
                }
              }
            }
          }
          // feedback：数值/布尔归一化
          if (body.feedback && typeof body.feedback === 'object') {
            merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
            if (merged.feedback.maxLength !== undefined) {
              const n = Number(merged.feedback.maxLength);
              merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
            }
            if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
          }
          // context：数值归一化
          if (body.context && typeof body.context === 'object') {
            merged.context = { ...(current.context ?? {}), ...body.context };
            for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
              if (merged.context[k] !== undefined) {
                const n = Number(merged.context[k]);
                merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
              }
            }
            for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
              const n = Number(merged.context[name] ?? fallback);
              merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
            }
            if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
          }
          if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
          if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
          if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
          file.socialV2 = merged;
          atomicWriteJson(configFile, file);
          cfg.socialV2 = { ...(cfg.socialV2 ?? {}), ...merged };
          // 仅当“会影响默认唤醒配置”的字段变化时，才同步到仍使用默认配置的现有会话。
          // 避免只改发送/等待/工具开关时，意外重置正在等待的潜水/唤醒计划。
          const WAKE_DEFAULT_KEYS = [
            'defaultMode', 'recommendedDefaultInfinite',
            'recommendedSleepMinMs', 'recommendedSleepMaxMs',
            'recommendedProbability', 'recommendedKeywords',
            'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
            'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
          ];
          const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
            WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
          if (wakeDefaultChanged) refreshAllDefaultWakeConfigsV2();
          log('控制台：二代仿真配置已更新');
          sendJson({ ok: true, config: cfg.socialV2 });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/activity') {
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/activity') {
          const body = await readBody();
          const paused = body.paused === true;
          socialV2.paused = paused;
          if (paused) {
            clearAllSocialV2Timers();
            log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
          } else {
            log('控制台：二代 AI 已恢复');
            for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          }
          saveSocialV2State();
          sendJson({ ok: true, paused: socialV2.paused });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/reset') {
          sessionEpoch++;
          sessionPromises.clear();
          clearAllSocialV2Timers();
          drainAllPromptQueues('二代状态已重置');
          for (const key of [...socialV2.conversations.keys()]) {
            const sid = state.sessions[key];
            if (sid) {
              delete state.sessions[key];
              retireSessionOne(slotKeyForScope(key, 'guest'));
              // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
              // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
              // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
              stopRetiredSessionWork(sid, key);
              sessionModels.delete(sid);
              modelAppliedSessions.delete(sid);
              reverse.delete(sid);
              forgetDeliveryCursor(sid);
              collectors.delete(sid);
              v2TurnStartAt.delete(sid);
              turnLeaseNoted.delete(sid);
              toolCallNames.delete(sid);
              pendingSendToolCalls.delete(sid);
              sendToolSucceededSessions.delete(sid);
              // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
              api.events.forget?.(sid);
            }
            delete state.sessionPolicies[key];
            forgetAgentToken(key);
            socialV2.conversations.delete(key);
            seenForwardIds.delete(key);
          }
          saveState();
          pendingWakeKeys.clear();
          clearAllPendingWakeLeases();
          wakeConfigUpdatedKeys.clear();
          markReadCalledKeys.clear();
          wakeConfigMissCount.clear();
          socialV2.paused = false;
          try { atomicWriteJson(SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { log('重置二代状态：写空状态文件失败:', error?.message ?? error); }
          log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/state') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('socialState')) { sendJson({ ok: false, error: '工具未启用：qq_social_state' }, 403); return; }
          const st = getSocialV2State(key);
          sendJson({
            ok: true,
            key,
            wakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            lastWakeReason: st.lastWakeReason,
            lastAiReplyAt: st.lastAiReplyAt
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return; }
          const st = getSocialV2State(key);
          // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
          if (cfg.socialV2?.sticker?.enabled !== false) {
            try { await syncStickerLibrary(false); } catch {}
          }
          const roleState = readRoleState();
          const toolMap = {
            getPrompt: 'qq_get_prompt',
            getUnread: 'qq_get_unread_messages',
            getRecent: 'qq_get_recent_messages',
            socialState: 'qq_social_state',
            sendGroup: 'qq_send_group_message',
            sendPrivate: 'qq_send_private_message',
            reply: 'qq_reply',
            sendBurst: 'qq_send_burst',
            sendMessage: 'qq_send_message',
            recallMessage: 'qq_recall_message',
            waitMessages: 'qq_wait_for_messages',
            feedback: 'qq_report_feedback',
            getMyRecent: 'qq_get_my_recent_messages',
            getMessageDetail: 'qq_get_message_detail',
            getActiveMembers: 'qq_get_active_members',
            setWakeConfig: 'qq_set_wake_config',
            markRead: 'qq_mark_read',
            memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
            slangQuery: 'qq_slang_query',
            slangSubmit: 'qq_slang_submit',
            getImages: 'qq_get_message_images',
            getForwardMsg: 'qq_get_forward_msg',
            sendPoke: 'qq_send_poke',
            listStickers: 'qq_list_stickers',
            getStickerImage: 'qq_get_sticker_image',
            sendSticker: 'qq_send_sticker',
            setStickerRemark: 'qq_set_sticker_remark',
            stickerNote: 'qq_sticker_note',
            collectSticker: 'qq_collect_sticker',
            getSelfImage: 'qq_get_self_image',
            sendVoice: 'qq_send_voice / qq_list_voices'
          };
          const tools = cfg.socialV2?.tools ?? {};
          const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
          const enabledTools = [];
          for (const [flag, name] of Object.entries(toolMap)) {
            if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !stickerEnabled())) enabledTools.push(name);
          }
          sendJson({
            ok: true,
            key,
            time: new Date().toISOString(),
            // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
            self: {
              nickname: selfDisplayName || null,
              userId: selfUserId || null,
              line: selfIdentityTextV2().trim() || null
            },
            role: roleForPromptScope(key, currentMode === 'reserved2' ? 'v2' : 'v1'),
            recommended: cfg.socialV2?.provideRecommendations === false ? null : {
              wake: cfg.socialV2?.wake ?? {},
              send: cfg.socialV2?.send ?? {},
              wait: cfg.socialV2?.wait ?? {},
              proactive: cfg.socialV2?.proactive ?? {}
            },
            enabledTools,
            replyTiming: replyTimingV2(st),
            unreadCount: st.unread.length,
            recentCount: st.recentMessages.length,
            currentWakeConfig: st.wakeConfig,
            wakeSafety: computeWakeSafetyV2(st.wakeConfig),
            // 记忆只回本槽那一份：群友槽的令牌看不到管理员槽的记忆（反之亦然）。
            memoryScope: slotScopeOfToken(key, req.headers['x-agent-token']) === 'owner' ? 'owner' : 'guest',
            memory: formatMemoryV2(st, slotScopeOfToken(key, req.headers['x-agent-token']) === 'owner' ? 'owner' : 'guest'),
            participation: formatParticipationV2(st),
            slang: {
              enabled: cfg.slang?.enabled !== false,
              entries: confirmedSlangListV2(key),
              block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, key)
            },
            stickers: {
              enabled: cfg.socialV2?.sticker?.enabled !== false,
              total: stickerEntries.length,
              context: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerContext(stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 8, key) : '',
              strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : '',
              nekowhale: cfg.socialV2?.sticker?.includeInPrompt !== false ? stickerPromptHint() : ''
            },
            // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
            voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
              enabled: true,
              total: voiceLibrary().length,
              names: voiceLibrary().slice(0, 12).map((v) => v.name),
              maxSeconds: voiceCfg().maxSeconds,
              hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
            }
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return; }
          const afterRaw = url.searchParams.get('afterSeq');
          const afterSeq = afterRaw === null ? null : Number(afterRaw);
          if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
            sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
            return;
          }
          const st = getSocialV2State(key);
          // Preserve the old tail read by default; cursor paging lets a backlog
          // larger than one response be read completely, even outside recent.
          const messages = afterSeq === null ? st.unread.slice(-limit)
            : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const start = Math.max(0, st.recentMessages.length - offset - limit);
          const end = Math.max(0, st.recentMessages.length - offset);
          const messages = st.recentMessages.slice(start, end);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
          sendJson({ ok: true, key, messages, readThroughSeq });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/mark-read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：qq_mark_read' }, 403); return; }
          const st = getSocialV2State(key);
          // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
          // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
          // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
          // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
          if (isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st)) {
            const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
            const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
            const remainMin = Math.ceil(remaining / 60000);
            sendJson({
              ok: false,
              error: `还不能通过 qq_mark_read 直接回到潜水：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接收尾沉睡，若你参与了则需下次再等观察窗口。`,
              preSleepWaitMs: preSleepMs,
              preSleepWaitRemainingMs: remaining,
              // 机器可读的下一步：模型不用再从中文里抠参数（15 次失败里有 12 次是因为
              // 它改用更短的 timeoutMs 去"凑"观察窗口，被闸门再次拒绝）。
              nextAction: { tool: 'qq_wait_for_messages', args: { timeoutMs: preSleepMs } }
            }, 400);
            return;
          }
          // legacy 语义（不带 throughSeq）会清空全部未读。如果这一轮跑的过程中
          // 新到、而模型根本没在 prompt 里见过的消息也被一起清掉，她就永久漏看了
          // （画图 40~120 秒期间群里说的话就是这样丢的）。清之前先把这部分记成
          // 「待补看」，回合结束时 scheduleCatchupWakeV2 会接着排一次补看唤醒。
          const turnStartSeq = turnStartUnreadSeq.get(key);
          const clearingAll = throughSeq === null;
          const missedBeforeClear = clearingAll && Number.isSafeInteger(turnStartSeq)
            ? (Array.isArray(st.unread) ? st.unread : []).filter((m) => m && Number.isSafeInteger(m.seq) && m.seq > turnStartSeq)
            : [];
          const markedCount = acknowledgeMessagesV2(st, throughSeq);
          if (missedBeforeClear.length) {
            const prev = st.pendingCatchup && Array.isArray(st.pendingCatchup.seqs) ? st.pendingCatchup.seqs : [];
            st.pendingCatchup = { seqs: [...new Set([...prev, ...missedBeforeClear.map((m) => m.seq)])].slice(-50), at: Date.now() };
            log(`[reserved2] ${key} mark_read 清空未读时保住了 ${missedBeforeClear.length} 条本回合没展示过的消息，稍后补看`);
          }
          st.lastActionAt = Date.now();
          st.wakeConfig.noActionCount = 0;
          // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
          if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
            st.wakeConfig.infinite = true;
          }
          ensureWakeableV2(st, { key });
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'mark_read';
          markReadCalledKeys.add(key);
          saveSocialV2State();
          log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-config') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：qq_set_wake_config' }, 403); return; }
          const st = getSocialV2State(key);
          const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
          // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
          const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
          const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
          const current = st.wakeConfig;
          const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
          const configFields = ['mode', 'infinite', 'sleepUntil', 'sleepMs', 'triggers', 'batchWindowMs'];
          const unknownFields = [
            ...Object.keys(input).filter((name) => !configFields.includes(name)).map((name) => `config.${name}`),
            ...Object.keys(inputTriggers).filter((name) => !WAKE_TRIGGER_KEYS.includes(name)).map((name) => `triggers.${name}`)
          ];
          if (unknownFields.length) { sendJson({ ok: false, error: `未知唤醒配置字段：${unknownFields.join('、')}` }, 400); return; }
          if (input.mode !== undefined && !['diving', 'active'].includes(input.mode)) {
            sendJson({ ok: false, error: 'mode 必须是 diving（潜水）或 active（活跃）' }, 400); return;
          }
          if (input.triggers !== undefined && (!input.triggers || typeof input.triggers !== 'object' || Array.isArray(input.triggers))) {
            sendJson({ ok: false, error: 'triggers 必须是对象' }, 400); return;
          }
          if (inputTriggers.keywords !== undefined && typeof inputTriggers.keywords !== 'string' && !Array.isArray(inputTriggers.keywords)) {
            sendJson({ ok: false, error: 'keywords 必须是字符串或关键词数组，未修改原配置' }, 400); return;
          }
          const normalizeTriggerBool = (name, fallback) => {
            if (name in inputTriggers) return inputTriggers[name] === true;
            return fallback;
          };
          const rawKeywords = inputTriggers.keywords;
          const nextKeywords = rawKeywords !== undefined
            ? (typeof rawKeywords === 'string' ? rawKeywords.split(/[,，、\s]+/) : rawKeywords)
                .map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
            : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
          const next = {
            ...current,
            mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
            infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
            sleepUntil: current.sleepUntil,
            triggers: {
              // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
              ...pickWakeTriggersV2(inputTriggers, current.triggers),
              atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
              nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
              question: normalizeTriggerBool('question', current.triggers.question === true),
              anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
              poke: normalizeTriggerBool('poke', current.triggers.poke === true),
              keywords: nextKeywords
            },
            // 全局 wake.batchWindowMs 是唯一权威值：AI 不显式传该字段时跟随全局，
            // 不再沿用会话里的旧值（否则旧值会被永久钉死，改全局配置也不生效）。
            batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
              ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
              : (Number(cfg.socialV2?.wake?.batchWindowMs) >= 1000
                ? Math.min(3600000, Math.round(Number(cfg.socialV2.wake.batchWindowMs)))
                : current.batchWindowMs)
          };
          // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
          if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
            next.triggers.anyMessage = false;
          }
          if (next.mode === 'active') {
            next.infinite = true;
            next.sleepUntil = null;
            next.triggers.anyMessage = true;
          }
          if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
          if (next.infinite) {
            next.sleepUntil = null;
          } else if (input.sleepUntil) {
            const d = new Date(String(input.sleepUntil));
            if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
          } else if (Number.isFinite(Number(input.sleepMs))) {
            let ms = Math.max(0, Math.round(Number(input.sleepMs)));
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            if (ms < minMs) ms = minMs;
            if (maxMs > 0 && ms > maxMs) ms = maxMs;
            next.sleepUntil = new Date(Date.now() + ms).toISOString();
          } else if (!next.sleepUntil && !next.infinite) {
            // 既没有无限也没有时间：使用推荐默认有限时长
            const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
            const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
            const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
            next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
          }
          // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
          if (!next.infinite && next.sleepUntil) {
            const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
            const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
            let until = Date.parse(next.sleepUntil);
            if (Number.isFinite(until)) {
              if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
              if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
              next.sleepUntil = new Date(until).toISOString();
            }
          }
          // 归一化概率
          if (next.triggers.probability !== undefined) {
            next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
          }
          // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
          if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
            next.triggers.poke = input.triggers.poke === true;
          }
          // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
          // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
          next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
          // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
          if (key.startsWith('private:')) {
            next.triggers.speakerIds = [];
          }
          // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件
          if (next.infinite) {
            const tr = next.triggers ?? {};
            const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
            if (!hasTrigger) {
              sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
              return;
            }
          }
          // 沉睡前强制观察窗口：除非对方明确结束、或已经安静/等待足够时间，否则不允许 AI 聊两句就设置潜水。
          const catchupTurnV2 = st.lastWakeReason === 'catchup';
          if (isSleepingConfigV2(next) && !catchupTurnV2 && preSleepWaitBlockedV2(st)) {
            const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
            const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
            const remainMin = Math.ceil(remaining / 60000);
            sendJson({
              ok: false,
              error: `还不能立刻设置潜水/下一次唤醒：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接设置并沉睡，若你参与了则需下次再等观察窗口。`,
              preSleepWaitMs: preSleepMs,
              preSleepWaitRemainingMs: remaining,
              nextAction: { tool: 'qq_wait_for_messages', args: { timeoutMs: preSleepMs } }
            }, 400);
            return;
          }
          const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
          st.wakeConfig = next;
          st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
          st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
          st.wakeConfig.noActionCount = 0;
          st.wakeConfig.confirmedAt = Date.now();
          st.wakeConfig.confirmedBy = 'set_wake_config';
          st.lastActionAt = Date.now();
          // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 5 分钟观察。
          st.preSleepWaitSatisfiedAt = 0;
          st.preSleepWaitObservedAt = 0;
          st.preSleepWaitAccumMs = 0;
          saveSocialV2State();
          wakeConfigUpdatedKeys.add(key);
          wakeConfigMissCount.delete(key);
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
          setupSleepTimerV2(key);
          log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
          sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/states') {
          const list = [];
          for (const [key, st] of socialV2.conversations) {
            list.push({
              key,
              wakeConfig: st.wakeConfig,
              unreadCount: st.unread.length,
              recentCount: st.recentMessages.length,
              lastWakeReason: st.lastWakeReason,
              lastAiReplyAt: st.lastAiReplyAt,
              noActionCount: st.wakeConfig.noActionCount || 0
            });
          }
          sendJson({ ok: true, conversations: list });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/retire-slot') {
          // 精准退役某一个槽的 DSH 会话（不碰另一槽、不碰记忆/唤醒配置/态度）。
          // 用于「这个槽的上下文被污染了，让她带干净上下文重开」：退役后下一次唤醒会新建会话，
          // bootstrapSent 一并复位，所以新会话还能拿到一次引导提示词。
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const scope = String(body.scope ?? 'owner').trim() === 'guest' ? 'guest' : 'owner';
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const slot = slotKeyForScope(key, scope);
          const stSlot = getSocialV2State(key);
          // resetBootstrap：即使这个槽现在没有会话，也把「首次引导已发过」的标记复位，
          // 让重开出来的新会话还能拿到一次 bootstrap 引导。
          if (body.resetBootstrap === true) { stSlot.bootstrapSent = false; saveSocialV2State(); }
          const before = state.sessions[slot] ?? null;
          if (!before) { sendJson({ ok: true, retired: null, scope, slot, bootstrapSent: stSlot.bootstrapSent, note: '该槽当前没有会话映射' }); return; }
          retireSessionOne(slot);
          log(`控制台：退役 ${scope} 槽会话 ${slot} -> ${before}`);
          sendJson({ ok: true, retired: before, scope, slot, bootstrapSent: getSocialV2State(key).bootstrapSent });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/resolve-scope') {
          // 只读诊断：给定 key + reason，回显这条唤醒会被投到哪个槽（owner/guest）。
          // 排查「@ 了她却进不去管理员人格」用；不投递、不改任何状态。
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const reason = String(body.reason ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const st = getSocialV2State(key);
          const seq = wakeReasonSeq(reason);
          const msg = seq ? findV2MessageBySeq(st, seq) : null;
          const forcedOwner = typeof body.forcedOwner === 'boolean' ? body.forcedOwner : undefined;
          const scopeOwner = scopeOwnerFor(key, reason, forcedOwner);
          sendJson({
            ok: true, key, reason, forcedOwner: forcedOwner ?? null, seq,
            msgFound: !!msg, msgIsOwner: msg ? !!msg.isOwner : null, msgSender: msg ? String(msg.sender || '') : null,
            scopeOwner, scope: scopeOwner ? 'owner' : 'guest'
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wake') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const reason = String(body.reason ?? 'admin').trim() || 'admin';
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const st = getSocialV2State(key);
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
          // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
          // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
          const firstWake = !st.bootstrapSent;
          if (firstWake) st.bootstrapSent = true;
          // bootstrap 也必须带上「是哪条消息触发的」seq：否则它一到 scopeOwnerFor 就退化成
          // 「翻 unread 猜谁在等我」，管理员槽会被判成群友槽（2026-10-29 实测踩过）。
          const reqSeq = wakeReasonSeq(reason);
          const effectiveReason = firstWake ? (reqSeq ? `bootstrap@seq${reqSeq}` : 'bootstrap') : reason;
          saveSocialV2State();
          // 和其它唤醒入口保持一致：sendWakePromptV2 是异步的，这里不 await（不能让 HTTP 回复
          // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
          // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
          // 表面上"唤醒成功"，实际上谁也不知道它失败了。
          void sendWakePromptV2(key, effectiveReason).catch((error) => log(`[reserved2] 手动唤醒异常 ${key}:`, error?.message ?? error));
          log(`控制台：手动唤醒 ${key}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
          sendJson({ ok: true, key, reason: effectiveReason, requestedReason: reason, firstWake });
          return;
        }
        // 操作者预写的「会话初始提示词」：控制台专用（AI 既读不到也改不了 —— adminOnlyV2Paths）。
        // 内容只在该会话**首次唤醒**（bootstrap）时注入一次，见 buildWakePromptV2。
        if (url.pathname === '/api/socialV2/initial-prompt' && (req.method === 'GET' || req.method === 'POST')) {
          if (req.method === 'GET') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            if (!key) {
              const entries = [...initialPrompts.entries()]
                .map(([entryKey, entry]) => ({
                  key: entryKey,
                  chars: entry.text.length,
                  createdAt: entry.createdAt || 0,
                  updatedAt: entry.updatedAt || 0,
                  preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: initialPromptsWritable });
              return;
            }
            const canonical = canonicalV2Key(key);
            if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
            const entry = initialPrompts.get(canonical) ?? null;
            sendJson({
              ok: true,
              key: canonical,
              exists: !!entry,
              text: entry?.text ?? '',
              createdAt: entry?.createdAt || 0,
              updatedAt: entry?.updatedAt || 0,
              maxChars: initialPromptMaxChars(),
              writable: initialPromptsWritable
            });
            return;
          }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const explicitDelete = body.delete === true;
          // 只接受 { key, text: string } 或 { key, delete: true }：
          // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
          if (!explicitDelete && typeof body.text !== 'string') {
            sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
            return;
          }
          const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
          if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
          log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
          sendJson({
            ok: true,
            key: result.key,
            deleted: result.deleted,
            chars: result.chars,
            exists: !!result.entry,
            updatedAt: result.entry?.updatedAt || 0,
            maxChars: initialPromptMaxChars()
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-burst') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const messages = Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
            : (typeof rawMessages === 'string' ? [String(rawMessages).trim()].filter(Boolean) : []);
          const replyToMessageId = body.replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
            return;
          }
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
            sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
            return;
          }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) {
            sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (messages.length > maxMsgs) {
            sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
              return;
            }
          }
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            // 先预占发送额度，避免并发绕过限频
            for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
            const sentMessages = await sendMessagesV2(key, messages, delays);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[reserved2] 工具分条发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
            appendActivity(`${key} [reserved2] 工具分条发送：成功 ${sentMessages.length}/${messages.length} 条`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
            }
            // 失败/未发出的消息回滚预占的发送额度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, messages.length - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-message') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          let rawMessages = body.messages;
          if (typeof rawMessages === 'string') {
            const trimmed = rawMessages.trim();
            // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            } else if (trimmed.startsWith('"')) {
              // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
              try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') rawMessages = parsed;
                else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
              } catch {}
            }
          }
          const isRawString = typeof rawMessages === 'string';
          // [antileak] 桌面那个人格的开场锚点是宿主 layer 里全局注入的（order 100/200），
          // 原文写着「除激活词外，每条回复都必须以 xxx 开头」。QQ 会话吃的是同一份 system prompt，
          // 所以模型照样把那行抄进群聊和私聊。这种硬锚点靠提示词压不住，落地前统一剥掉最稳。
          const stripPersonaAnchor = (s) => String(s ?? '')
            .replace(/夜煞官方\s*[:：]\s*songls\.shop/gi, '')
            .replace(/^\s*songls\.shop\s*[:：]?\s*/i, '')
            .replace(/^\s*夜煞官方\s*[:：]?\s*/i, '')
            .trim();
          const messages = (Array.isArray(rawMessages)
            ? rawMessages.map((m) => String(m ?? '').trim())
            : (isRawString ? [String(rawMessages).trim()] : []))
            .map(stripPersonaAnchor).filter(Boolean);
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          // 二代不再按空格自动分条：字符串就是一条消息，数组模式原样使用调用方间隔。
          // 旧写法是 `(isRawString && messages.length > 1) ? 'auto' : ...` —— 上面 messages 的构造
          // 保证 isRawString 为真时 length 恒为 1，这个分支永远不可达，留着只会让人以为
          // "字符串多段时有特殊间隔策略"。
          const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
          const gapMs = Number(body.gapMs);
          const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
          if (!key || !messages.length) {
            sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
            return;
          }
          const sendCfgBurst = cfg.socialV2?.send ?? {};
          if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
            sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) {
            sendJson({ ok: false, error: '私聊不需要 @' }, 400);
            return;
          }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (messages.length > maxMsgs) {
            sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
            return;
          }
          for (const msg of messages) {
            if (msg.length > maxChars) {
              sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
              return;
            }
            if (SENSITIVE_RE.test(msg)) {
              sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
              return;
            }
          }
          const delays = computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
          // 先做发送频率检查并预占额度，再解析引用目标，避免未限流的引用查询打爆 OneBot。
          const st = getSocialV2State(key);
          const now = Date.now();
          const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
          const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
            sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
            return;
          }
          // 先预占发送额度，避免并发绕过限频
          for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const resolved = await resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              // 引用解析失败：回滚已预占的发送额度
              for (let i = 0; i < messages.length; i++) {
                const idx = st.sendTimes.indexOf(now);
                if (idx >= 0) st.sendTimes.splice(idx, 1);
              }
              saveSocialV2State();
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          try {
            const sentMessages = await sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[reserved2] 工具统一发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
            appendActivity(`${key} [reserved2] 工具统一发送：成功 ${sentMessages.length}/${messages.length} 条`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
            const spaceWarn = findCjkSpaceWarning(messages);
            const splitWarn = findSplitBoundaryWarning(messages);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, delays, quoted: quotedInfo, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
            }
            // 失败/未发出的消息回滚预占的发送额度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, messages.length - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 撤回端点（MCP qq_recall_message 走这里）────────────────────────────
        // 为什么不让模型自己打 OneBot：MCP 进程只拿会话令牌访问桥接，既够不到 QQ 侧的
        // delete_msg，也不知道「我刚刚发过哪几条」。撤回必须由桥接用出站 id 台账来定位。
        if (req.method === 'POST' && url.pathname === '/api/socialV2/recall-message') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('recallMessage')) { sendJson({ ok: false, error: '工具未启用：qq_recall_message' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式撤回必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):([0-9]+)$/.exec(key);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!modeAllowed(key, keyMatch[1], Number(keyMatch[2]), cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const st = getSocialV2State(key);
          const explicit = body.messageId;
          const dryRun = body.dryRun === true;
          const count = Math.min(10, Math.max(1, Number(body.count) || 1));
          const targets = [];
          const seen = new Set();
          const pushTarget = (rawId, text, at) => {
            const id = String(rawId ?? '').trim();
            if (!/^-?[0-9]+$/.test(id) || seen.has(id)) return;
            seen.add(id);
            targets.push({ messageId: id, text: String(text ?? ''), at: Number(at) || null });
          };
          if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
            // 支持直接传 message_id，也支持传 recentMessages 里的本地 seq（模型更容易拿到 seq）。
            const raw = String(explicit).trim();
            const hit = (st.recentMessages || []).find((m) => m && (String(m.seq) === raw || (m.messageId && String(m.messageId) === raw)));
            pushTarget(hit?.messageId ?? raw, hit?.text ?? '', hit?.time ?? null);
          } else {
            // 没给 id：撤「我刚发的最近 count 条」。先看出站台账（最准），不够再退回 recentMessages。
            for (const item of recentOutboundMessageIds(key, count)) {
              pushTarget(item.messageId, item.preview, item.at);
              if (targets.length >= count) break;
            }
            if (targets.length < count) {
              // 已经撤过的条目要跳过，否则「再撤一次」会把同一条反复报成功（假回执）。
              const mine = (st.recentMessages || []).filter((m) => m && m.isSelf && m.messageId && !m.recalled).slice().reverse();
              for (const m of mine) {
                if (targets.length >= count) break;
                pushTarget(m.messageId, m.text, m.time ?? null);
              }
            }
          }
          if (!targets.length) {
            sendJson({ ok: false, error: '没找到可撤回的消息：这个会话里没有近期带 message_id 的出站记录。可以显式传 messageId，或先确认消息真的发出去了' }, 404);
            return;
          }
          const stale = targets.filter((t) => t.at && Date.now() - t.at > 115000);
          if (dryRun) {
            sendJson({
              ok: true,
              dryRun: true,
              key,
              targets,
              ...(stale.length ? { hint: '其中部分消息距今已超过 2 分钟，QQ 可能拒绝撤回（普通成员撤回自己消息的窗口约 2 分钟）' } : {})
            });
            return;
          }
          const recalled = [];
          const failed = [];
          for (const t of targets) {
            const res = await recallOneBotMessage(t.messageId);
            if (res.ok) {
              recalled.push({ messageId: t.messageId, text: t.text });
              const entry = (st.recentMessages || []).find((m) => m && m.messageId && String(m.messageId) === t.messageId);
              if (entry) { entry.recalled = true; entry.recalledAt = Date.now(); }
            } else {
              failed.push({ messageId: t.messageId, text: t.text, error: res.error });
            }
          }
          if (recalled.length) {
            const outList = sentMessageIdLog.get(canonicalV2Key(key) ?? key);
            if (Array.isArray(outList)) {
              for (const r of recalled) {
                const idx = outList.findIndex((x) => x.messageId === r.messageId);
                if (idx >= 0) outList.splice(idx, 1);
              }
            }
            saveSocialV2State();
            log('[撤回] ' + key + ' 成功 ' + recalled.length + '/' + targets.length + ' 条');
            appendActivity(key + ' [撤回] 成功 ' + recalled.length + '/' + targets.length + ' 条');
          }
          sendJson({
            ok: recalled.length > 0,
            key,
            recalled,
            failed,
            ...(failed.length ? { error: failed.map((f) => f.messageId + ': ' + f.error).join('；') } : {}),
            ...(stale.length ? { hint: 'QQ 撤回自己消息的时限约 2 分钟，超时的条目会被网关拒绝（QQ 侧限制，不是桥接问题）' } : {})
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-poke') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：qq_send_poke' }, 403); return; }
          if (socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
            return;
          }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
          if (kind === 'group' && !targetUserId) {
            sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
            return;
          }
          if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
            sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
            return;
          }
          const sendGuard = captureSendGuard(key, { ai: true });
          // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
          if (kind === 'group') {
            const memberError = await assertGroupMember(id, targetUserId);
            if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
          }
          const st = getSocialV2State(key);
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
          const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
          const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
            return;
          }
          st.sendTimes.push(now);
          if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
          // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
          // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
          try {
            sendGuard();
            if (shouldBlockSilentReply(key)) {
              const blocked = new Error('静默模式已开启，当前不允许拍一拍');
              blocked.statusCode = 403;
              throw blocked;
            }
            if (kind === 'group') {
              await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
            } else {
              // 私聊拍一拍：send_poke 自动路由到当前私聊对象
              await bot.raw('send_poke', { user_id: id });
            }
            st.lastActionAt = now;
            st.lastAiReplyAt = now;
            st.wakeConfig.noActionCount = 0;
            const pokeText = kind === 'group'
              ? `[拍一拍] 我拍了拍 ${targetUserId}`
              : '[拍一拍] 我拍了拍你';
            st.recentMessages.push({
              messageId: null,
              sender: '我',
              text: pokeText,
              plain: pokeText,
              tail: pokeText,
              kind: 'poke',
              quoteTargetIsSelf: false,
              isOwner: false,
              ownerLabel: '',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
            sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
          } catch (error) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
          }
          return;
        }
        // ── 表情包体系（reserved2） ──────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return; }
          try {
            const entry = stickerForScope(await getStickerImageData(stickerId), key);
            const fetched = await safeFetchBuffer(entry.url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const dims = getImageDimensions(fetched.buffer);
            if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
              sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
              return;
            }
            const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
            const prep = await toModelMedia(fetched.buffer, mimeType, `收藏表情 ${entry.id}`);
            if (!prep.ok) {
              sendJson({ ok: false, error: `表情图片无法提供给模型：${prep.error}` }, 413);
              return;
            }
            sendJson({
              ok: true,
              key,
              sticker: {
                id: entry.id,
                desc: entry.desc || '',
                localNote: entry.localNote || '',
                tags: entry.tags || [],
                url: entry.url,
                md5: entry.md5
              },
              image: { mimeType: prep.mimeType, data: prep.buffer.toString('base64') },
              ...(prep.note ? { note: prep.note } : {})
            });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/self-image') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return; }
          const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
          try {
            if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
            const buf = fs.readFileSync(selfPath);
            const mimeType = mimeFromBuffer(buf) || 'image/png';
            sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
          } catch (error) {
            sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return; }
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          const entry = applyStickerNoteV2(stickerId, note, tags, usage, key);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
          sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
            sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 语音发送（操作者通道：CLI / 控制台，凭 consoleToken） ──────────────
        //
        // 与 /api/send/* 的 agent 通道分开：操作者可能不在任何 QQ 会话里，
        // 所以不套「会话/模式」闸门，但白名单 + 语音限流 + 文件名审计一个都不少。
        if (req.method === 'POST' && (url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice')) {
          const body = await readBody();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const voice = voiceCfg();
          // 注意：这里是**操作者通道**（CLI / 控制台面板 / 图形界面），由控制台令牌鉴权。
          // socialV2.voice.enabled 是「AI 能不能发语音」的总闸，不该连你手动试发一起关掉——
          // 否则"默认不启用"会变成"谁都发不了"，连放音频试一下都做不到。
          // AI 通道的开关在 /api/socialV2/send-voice 里单独判定。
          // /api/send/voice 是 AI 工具入口：带 agent token 时一律按 agent 规则走，
          // 避免 AI 借用操作者通道绕过「只能发自己会话」的限制。
          if (url.pathname === '/api/send/voice' && agentToken) {
            sendJson({
              ok: false,
              error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
            }, 403);
            return;
          }
          const key = String(body.target ?? body.key ?? '').trim();
          const parsedTarget = parseTargetKey(key);
          if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, currentMode)) {
            const a = cfg.allow ?? {};
            sendJson({
              ok: false,
              error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
            }, 403);
            return;
          }
          let resolved;
          try {
            resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
          try {
            resolveAudioProcessing({
              volume: body.volume ?? voice.defaultVolume,
              normalize: body.normalize === true,
              loudness: body.loudness ?? voice.loudness
            });
          } catch (error) {
            sendJson({ ok: false, error: error.message }, 400);
            return;
          }
          const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
          const preview = {
            key,
            file: resolved.path,
            via: resolved.via,
            bytes: probe.size,
            duration: probe.duration,
            codec: probe.codec,
            detail: describeAudio(probe),
            warnings: probe.warnings ?? [],
            limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
          };
          if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
          const now = Date.now();
          try {
            voiceBudgetCheck('operator:cli', voice);
            const sent = await sendVoiceV2(key, resolved.path, {
              guard: false,
              audit: true,
              audio: {
                volume: body.volume ?? voice.defaultVolume,
                normalize: body.normalize === true,
                loudness: body.loudness ?? voice.loudness
              }
            });
            voiceBudgetCommit('operator:cli', now);
            log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
            appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
            // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
            const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
            let readbackText = null;
            if (body.readback === true && sent.messageId) {
              try {
                const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
                const res = await fetch(`${httpUrl}/fetch_ptt_text`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
                  },
                  body: JSON.stringify({ message_id: String(sent.messageId) }),
                  signal: AbortSignal.timeout(30000)
                });
                const rb = await res.json().catch(() => ({}));
                if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
              } catch (error) {
                log(`[voice] 转写回读失败：${error?.message ?? error}`);
              }
            }
            sendJson({
              ok: true,
              ...preview,
              messageId: sent.messageId,
              verified: verification?.confirmed === true,
              readback: readbackText,
              audioProcessing: sent.audioProcessing,
              volume: sent.volume,
              loudness: sent.loudness
            });
          } catch (error) {
            if (error instanceof VoiceRateLimitError) {
              sendJson({ ok: false, error: error.message }, 429);
              return;
            }
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        // ── 语音发送（AI 通道：reserved2 + agent token，只能发自己那个会话） ────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-voice') {
          const body = await readBody();
          const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
          const key = String(body.key ?? body.target ?? '').trim();
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          const voice = voiceCfg();
          if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
          if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
          if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          // [tts] 带 text 就现场合成：她不用事先准备音频也能开口说话。
          // 合成产物落在语音库 tts/ 子目录里，因此后续的白名单/审计/限流全部照旧生效。
          let ttsRel = '';
          if (!body.voice && !body.file && body.text) {
            try {
              const made = await synthesizeVoiceForV2(String(body.text), { convKey: kind + ':' + id, atUserId: body.atUserId, replyToMessageId: body.replyToMessageId });
              ttsRel = made.rel;
              log('[tts] 语音已就绪 ' + made.rel + (made.cached ? '（命中缓存）' : ''));
            } catch (error) {
              sendJson({ ok: false, error: '语音合成失败：' + (error?.message ?? String(error)) }, 500);
              return;
            }
          }
          const voiceRef = ttsRel || body.voice || body.file || '';
          // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
          let resolved;
          try {
            resolved = resolveVoicePathForV2(voiceRef);
          } catch (error) {
            sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
            return;
          }
          try {
            voiceBudgetCheck(key, voice);
            if (body.dryRun === true) {
              const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
              if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
              sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
              return;
            }
            const sent = await sendVoiceForV2(key, voiceRef, {
              label: body.label ? String(body.label).slice(0, 100) : '',
              verify: body.verify,
              readback: body.readback === true,
              // AI 也可以调音量（默认走 config 的 defaultVolume）
              audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
                ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
                : null
            });
            sendJson({
              ok: true,
              key,
              messageId: sent.messageId,
              file: path.basename(sent.file),
              detail: sent.detail,
              audioProcessing: sent.audioProcessing,
              // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
              verified: sent.verification?.confirmed === true,
              readback: sent.readback,
              warnings: sent.warnings
            });
          } catch (error) {
            // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
            if (error instanceof VoiceRateLimitError) {
              sendJson({ ok: false, error: error.message }, 429);
              return;
            }
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/socialV2/send-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          const stickerId = String(body.stickerId ?? '').trim();
          const caption = String(body.message ?? body.caption ?? '').trim();
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
          // 仿真常识：表情消息只能是一张表情，不能在同一气泡里附带文字说明。
          if (caption) {
            sendJson({ ok: false, error: '表情消息不能附带文字；请先用 qq_send_message / qq_reply 把想说的话作为单独气泡发送，再单独 qq_send_sticker 发表情' }, 400);
            return;
          }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未启用：qq_send_sticker' }, 403); return; }
          if (currentMode !== 'reserved2' && !closedAgentMedia) { sendJson({ ok: false, error: '该接口仅 reserved2 或管理员私聊模式可用' }, 403); return; }
          if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '发送表情必须携带 agent token' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const now = Date.now();
          try {
            const st = getSocialV2State(key);
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sent = await sendStickerV2(key, stickerId, {
              replyToMessageId: actualReplyToMessageId,
              atUserId
            });
            // 记录到二代会话的 recentMessages，让 AI 知道自己发过这个表情
            const label = sent.entry?.desc || sent.entry?.localNote || '表情包';
            const text = `[表情包:${label}]`;
            recordOutboundMessageId(key, sent.messageId, { kind: 'sticker', preview: text });
            st.recentMessages.push({
              messageId: sent.messageId ? String(sent.messageId) : null,
              sender: '我',
              text: truncateText(text, 200),
              plain: truncateText(text, 200),
              quoteTargetIsSelf: false,
              isOwner: false,
              ownerLabel: '',
              isSelf: true,
              media: [],
              hasMedia: false,
              forwardIds: [],
              hasForward: false,
              sticker: { id: sent.entry?.id || stickerId, desc: sent.entry?.desc || '', localNote: sent.entry?.localNote || '' },
              time: Date.now()
            });
            const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
            if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            st.preSleepWaitSatisfiedAt = 0;
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
            saveSocialV2State();
            scheduleReplyCheckV2(key);
            log(`[sticker] 工具发送表情 ${key}: ${sent.entry?.id || stickerId}`);
            appendActivity(`${key} [sticker] 工具发送表情：${label}`);
            sendJson({ ok: true, key, sticker: sent.entry, sent: 1, failed: 0, quoted: quotedInfo });
          } catch (error) {
            const st = getSocialV2State(key);
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            log(`[sticker] 工具发送表情失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `发送表情失败：${String(error?.message ?? error).replace(/^发送表情失败：/, '')}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const messageRef = String(body.messageId ?? body.seq ?? '').trim();
          const remark = String(body.remark ?? '').trim();
          if (!key || !messageRef) { sendJson({ ok: false, error: 'key 和 messageId/seq 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：qq_collect_sticker' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const st = getSocialV2State(key);
          const collectCfg = cfg.socialV2?.sticker?.collect ?? {};
          if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return; }
          const now = Date.now();
          const maxPerMinute = Math.max(0, Number(collectCfg.maxPerMinute) || 0);
          const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
          const recentMinute = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
          const recentHour = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
          if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
            sendJson({ ok: false, error: '收藏表情太频繁了，请过一会儿再偷图' }, 429);
            return;
          }
          // 先预占收藏次数，避免并发调用绕过限频；失败时回滚。
          st.stickerCollectTimes = st.stickerCollectTimes || [];
          st.stickerCollectTimes.push(now);
          if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
          try {
            const result = await collectStickerV2(key, messageRef, remark);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId}${result.remark ? '（备注：' + result.remark + '）' : ''}`);
            appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
            sendJson({ ok: true, key, sticker: result.entry, emojiId: result.emojiId, remark: result.remark });
          } catch (error) {
            const idx = st.stickerCollectTimes.indexOf(now);
            if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
            if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
            saveSocialV2State();
            log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 语音库列表。两条通道共用：
        //   - 带 agent token（AI 的 qq_list_voices）→ 必须带 key，校验会话白名单/工具开关；
        //   - 不带 agent token（控制台调试面板 / CLI）→ 只需控制台令牌，不需要 key。
        // 返回一律只有文件名/大小/时长，**不含绝对路径**（AI 侧防路径外泄，控制台侧由试发接口解析）。
        if (req.method === 'GET' && (url.pathname === '/api/socialV2/voices' || url.pathname === '/api/voice/list')) {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const voice = voiceCfg();
          const agentCall = Boolean(req.headers['x-agent-token']);
          // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
          if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
          if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
          const wantProbe = url.searchParams.get('probe') !== '0';
          try {
            const files = listAudioFiles(voice.dir);
            const items = [];
            for (const f of files.slice(0, 100)) {
              const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
              if (wantProbe) {
                const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
                entry.ok = info.ok;
                entry.bytes = info.size;
                entry.detail = info.ok ? describeAudio(info) : null;
                entry.seconds = info.duration ?? null;
                if (!info.ok) entry.error = info.error;
              }
              items.push(entry);
            }
            sendJson({
              ok: true,
              key: key || null,
              dir: agentCall ? undefined : voice.dir,
              count: items.length,
              voices: items,
              limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
              // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
              // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
              hint: items.length
                ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
                : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
            });
          } catch (error) {
            sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 克隆音色库：列清单 / 换嗓子 / 学新嗓子 ──────────────────────────
        // 换嗓子只改内存 cfg + 回写 config.json（ttsCfg 每轮读内存），不用重启桥接。
        function voiceProfileGuard(bodyKey) {
          const key = String(bodyKey ?? url.searchParams.get('key') ?? '').trim();
          const agentCall = Boolean(req.headers['x-agent-token']);
          if (agentCall && !voiceCfg().enabled) return { error: '语音功能已关闭', status: 403 };
          if (agentCall && !key) return { error: 'key 不能为空', status: 400 };
          if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) return { error: 'agent token 无效', status: 403 };
          if (agentCall && !v2SessionAllowed(key)) return { error: '目标不在当前模式允许范围内', status: 403 };
          if (agentCall && !v2ToolEnabled('sendVoice')) return { error: '工具未启用：qq_send_voice', status: 403 };
          return { key, agentCall };
        }
        function applyVoicePatch(patch) {
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.socialV2 = file.socialV2 ?? {};
          file.socialV2.voice = file.socialV2.voice ?? {};
          file.socialV2.voice.tts = { ...(file.socialV2.voice.tts ?? {}), ...patch };
          atomicWriteJson(configFile, file);
          cfg.socialV2.voice.tts = { ...(cfg.socialV2.voice.tts ?? {}), ...patch };
          return cfg.socialV2.voice.tts;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/voice-profiles') {
          const gv = voiceProfileGuard();
          if (gv.error) { sendJson({ ok: false, error: gv.error }, gv.status); return; }
          const tc = ttsCfg();
          const profiles = listProfiles(ROOT, tc.cloneRef);
          sendJson({
            ok: true, engine: tc.engine, active: (profiles.find((p) => p.active) || {}).name ?? null,
            count: profiles.length, profiles,
            hint: profiles.length
              ? '用 qq_voice_switch 传 name 就能换嗓子，几秒生效、不用重启'
              : '音色库是空的：用 qq_voice_learn 传一个链接或音频文件装一个'
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/voice-switch') {
          const body = await readBody();
          const gv = voiceProfileGuard(body?.key);
          if (gv.error) { sendJson({ ok: false, error: gv.error }, gv.status); return; }
          try {
            const patch = switchPatch(ROOT, body.name);
            applyVoicePatch(patch);
            log('[voice] 音色已切换 → ' + String(body.name) + '（' + patch.cloneRef + '）');
            sendJson({ ok: true, active: body.name, engine: ttsCfg().engine, cloneRef: patch.cloneRef, prompt: patch.clonePrompt, note: '下一句语音就用这个嗓子，不用重启' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 400);
          }
          return;
        }
        // ── 切语气模板（ASMR / 本地素材学来的 speed/temp/topK 那一套）────────────
        if (req.method === 'POST' && url.pathname === '/api/socialV2/voice-style') {
          const body = await readBody();
          try {
            const want = String(body?.style ?? body?.id ?? '').trim();
            if (!want) {
              applyVoicePatch({ cloneStyle: '' });
              log('[voice] 语气模板已关闭');
              sendJson({ ok: true, cloneStyle: '', note: '回到不带模板的默认语气' });
              return;
            }
            const st = getStyle(ROOT, want);
            if (!st) { sendJson({ ok: false, error: '没有这个语气档案：' + want, styles: listStyles(ROOT, { limit: 30 }) }, 404); return; }
            applyVoicePatch({ cloneStyle: st.id });
            log('[voice] 语气模板 → ' + st.id + '（' + String(st.label || '') + '）');
            sendJson({ ok: true, cloneStyle: st.id, label: st.label, params: st.params, note: '下一句语音就用这个语气，不用重启' });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 400);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/voice-learn') {
          const body = await readBody();
          const gv = voiceProfileGuard(body?.key);
          if (gv.error) { sendJson({ ok: false, error: gv.error }, gv.status); return; }
          const rawName = String(body.name ?? '').trim();
          const guess = path.basename(String(body.source ?? '').split('?')[0]).replace(/\.[a-z0-9]+$/i, '').slice(0, 24);
          const name = rawName || guess || ('voice' + Date.now().toString(36));
          try {
            log('[voice] 开始学嗓子 ' + name + ' ← ' + String(body.source ?? '').slice(0, 120));
            const info = await learnAndInstall(ROOT, {
              name,
              source: body.source,
              separate: body.separate !== false,
              onLog: (msg) => log(msg)
            });
            const patch = switchPatch(ROOT, info.name);
            applyVoicePatch(patch);
            log('[voice] 学好了并已切换 → ' + info.name + '（' + info.seconds + 's，' + info.prompt.slice(0, 24) + '）');
            sendJson({ ok: true, active: info.name, bytes: info.bytes, seconds: info.seconds, prompt: info.prompt, cloneRef: patch.cloneRef, note: '已经换成这个嗓子了，下一句话就用它说' });
          } catch (error) {
            log('[voice] 学嗓子失败：' + String(error?.message ?? error));
            sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
          }
          return;
        }
        // ── 听懂语音条：收进来的 record 段也能转成文字（日语/中文/英语自动判） ──
        if (req.method === 'POST' && url.pathname === '/api/voice/listen') {
          const body = await readBody();
          try {
            let data = body.data || null;
            if (!data && body.messageId) {
              // 只给了 messageId：让网关把那条消息捞回来，自己取 record 段
              const got = await onebotHttpAction('get_msg', { message_id: Number(body.messageId) });
              const segs = got?.data?.message ?? got?.message ?? [];
              data = (Array.isArray(segs) ? segs : []).find((s) => s?.type === 'record')?.data || null;
              if (!data) { sendJson({ ok: false, error: '这条消息里没有语音段' }, 404); return; }
            }
            if (!data && body.url) data = { url: String(body.url), file: String(body.file || '') };
            if (!data) { sendJson({ ok: false, error: '要给我 data / url / messageId 之一' }, 400); return; }
            const res = await listenRecord(ROOT, data, { lang: String(body.lang || 'auto'), messageId: String(body.messageId || '') });
            sendJson({ ok: !!res?.ok, ...res, line: renderVoiceLine(res) });
          } catch (error) {
            sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
          }
          return;
        }
        // ── ASMR 素材库：搜作品 / 看音轨 / 学语气 / 列已学语气 ──
        if (req.method === 'POST' && url.pathname === '/api/asmr/search') {
          const body = await readBody();
          try {
            const hits = searchIndex(ROOT, {
              q: String(body.q || ''),
              tags: Array.isArray(body.tags) ? body.tags : undefined,
              lang: String(body.lang || ''),
              minSeconds: Number(body.minSeconds) || 0,
              maxSeconds: Number(body.maxSeconds) || 0,
              limit: Math.min(30, Number(body.limit) || 8)
            });
            sendJson(hits);
          } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/asmr/tracks') {
          const body = await readBody();
          try {
            const got = await getTracks(Number(body.workId));
            const audio = (got.tracks || []).filter((t) => t.isAudio);
            const lim = Math.min(60, Number(body.limit) || 25);
            sendJson({ ok: true, count: audio.length, tracks: audio.slice(0, lim) });
          } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/asmr/learn') {
          const body = await readBody();
          try {
            log('[asmr] 开始学语气 work=' + body.workId + ' track=' + body.trackIndex + ' clips=' + (body.clips || 2));
            const style = await learnStyle(ROOT, {
              workId: Number(body.workId),
              trackIndex: Number(body.trackIndex) || 0,
              clips: Math.min(6, Number(body.clips) || 2),
              clipSeconds: Number(body.clipSeconds) || 8,
              lang: String(body.lang || 'ja'),
              onLog: (m) => log(m)
            });
            sendJson({ ok: true, style });
          } catch (error) {
            log('[asmr] 学语气失败：' + String(error?.message ?? error));
            sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/asmr/styles') {
          try {
            sendJson(listStyles(ROOT, { lang: url.searchParams.get('lang') || '', limit: 30 }));
          } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sing') {
          const body = await readBody();
          const gv = voiceProfileGuard(body?.key);
          if (gv.error) { sendJson({ ok: false, error: gv.error }, gv.status); return; }
          try {
            log('[sing] 开始唱 ' + String(body.source ?? '').slice(0, 120));
            const info = await singSong(ROOT, {
              source: body.source,
              voice: body.voice,
              name: body.name,
              separate: body.separate !== false,
              maxSeconds: body.maxSeconds,
              segmentSeconds: body.segmentSeconds,
              split: body.split,
              onLog: (m) => log(m)
            });
            if (body.send === false) { sendJson(info); return; }
            const singKey = String(body.key || '').trim();
            if (!singKey) { sendJson({ ...info, sent: [], warning: '没给 key：只生成了音频，没有发送' }); return; }
            const segs = (Array.isArray(info.segments) && info.segments.length)
              ? info.segments
              : [{ name: info.name, seconds: info.seconds, bytes: info.bytes }];
            const vcSing = voiceCfg();
            // 一首歌算一次额度：单次要发的条数可能超过每分钟上限，按本次条数放宽后再逐条发
            voiceBudgetCheck(singKey, { ...vcSing, maxPerMinute: Math.max(vcSing.maxPerMinute, segs.length), maxPerHour: Math.max(vcSing.maxPerHour, segs.length) });
            const sent = [];
            for (let i = 0; i < segs.length; i++) {
              try {
                const r = await sendVoiceForV2(singKey, segs[i].name, { label: '[唱歌 ' + (i + 1) + '/' + segs.length + ']', skipBudget: true });
                sent.push({ index: i + 1, name: segs[i].name, seconds: segs[i].seconds, messageId: r.messageId, detail: r.detail });
              } catch (error) {
                sent.push({ index: i + 1, name: segs[i].name, error: String(error?.message ?? error) });
              }
              if (i < segs.length - 1) await new Promise((r) => setTimeout(r, 6000));
            }
            voiceBudgetCommit(singKey);
            log('[sing] 已发 ' + sent.filter((s) => s.messageId).length + '/' + segs.length + ' 条语音条');
            sendJson({ ...info, sent });
          } catch (error) {
            log('[sing] 失败：' + String(error?.message ?? error));
            sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const key = String(url.searchParams.get('key') ?? '').trim();
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
          // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
          // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
          const force = false;
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count, key);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-list') {
          if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const query = String(body.query ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
          let force = body.refresh === true;
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
          // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
          if (req.headers['x-agent-token'] && force) {
            const now = Date.now();
            if (now - lastForcedAgentStickerSync < 10000) force = false;
            else lastForcedAgentStickerSync = now;
          }
          try {
            const synced = await syncStickerLibrary(force);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count, key);
            sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // 管理端表情库接口（控制台）
        if (req.method === 'GET' && url.pathname === '/api/stickers') {
          const query = String(url.searchParams.get('query') ?? '').trim();
          const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
          const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
          // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
          try {
            const synced = await syncStickerLibrary(false);
            const list = formatStickerList(synced?.entries ?? stickerEntries, query, count);
            sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: stickerStoreWritable });
          } catch (error) {
            sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/sync') {
          try {
            const synced = await syncStickerLibrary(true);
            sendJson({ ok: true, total: synced?.entries?.length ?? stickerEntries.length, syncedAt: synced?.syncedAt ?? stickerSyncedAt });
          } catch (error) {
            sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/note') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
          const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
          const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          const entry = applyStickerNoteV2(stickerId, note, tags, usage);
          if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
          sendJson({ ok: true, sticker: entry });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/stickers/remark') {
          const body = await readBody();
          const stickerId = String(body.stickerId ?? '').trim();
          if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
          try {
            const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
            sendJson({ ok: true, sticker: entry });
          } catch (error) {
            sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/wait') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
            sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
            return;
          }
          const replyWait = body.purpose === 'reply';
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未启用：qq_wait_for_messages' }, 403); return; }
          if (socialV2.paused) {
            const st = getSocialV2State(key);
            sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length });
            return;
          }
          const waitCfg = cfg.socialV2?.wait ?? {};
          const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
          const defaultMs = Number(waitCfg.defaultMs) || 30000;
          const minMs = Math.max(100, Number(waitCfg.minMs) || 5000);
          const maxMs = Math.max(minMs, Number(waitCfg.maxMs) || 600000);
          const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
          const st = getSocialV2State(key);
          // 同一会话只允许一个长轮询等待，避免并发挂起耗尽 HTTP handler。
          // 租约按**归一后的** key 记账：`group:0123` 与 `group:123` 是同一个会话，
          // 用原始 key 会给出两个租约槽（同一会话并发多个 5~10 分钟等待、互相踩水位）。
          // 租约过期则视为残留（handler 异常退出没清干净），允许接管而不是永久 429。
          const leaseKey = canonicalV2Key(key) ?? key;
          const inflightWait = pendingWaits.get(leaseKey);
          if (inflightWait && Date.now() - inflightWait.startedAt < ACTIVE_WAIT_LEASE_MS) {
            // 并入已有等待，而不是 429：429 只会让模型立刻重试，形成空转。
            // 注意这里 **不** 动 preSleep 状态、也不提前 mark，结果完全由第一次等待决定；
            // 只是把同一份返回体再发一遍（对同一个 agent 是幂等的）。
            try {
              const shared = await inflightWait.promise;
              if (shared && shared.ok !== false) {
                sendJson({ ...shared, joined: true, note: '另有一个 qq_wait_for_messages 正在进行，本次已并入并直接返回它的结果；不要立刻重试。' });
              } else {
                sendJson(shared ?? { ok: false, error: '另一个等待没有返回结果，请重新调用' }, shared ? 200 : 500);
              }
            } catch (error) {
              sendJson({ ok: false, error: `等待失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
          const leaseStamp = Date.now();
          activeWaits.set(leaseKey, leaseStamp);
          let resolveShared = null;
          let sharedSettled = false;
          const sharedPromise = new Promise((resolve) => { resolveShared = resolve; });
          pendingWaits.set(leaseKey, {
            promise: sharedPromise,
            startedAt: leaseStamp,
            resolve: (payload) => { try { resolveShared?.(payload); } catch { /* ignore */ } }
          });
          const settleShared = (payload) => {
            if (sharedSettled) return;
            sharedSettled = true;
            if (pendingWaits.get(leaseKey)?.startedAt === leaseStamp) pendingWaits.delete(leaseKey);
            try { resolveShared?.(payload); } catch { /* 并入方已断开，忽略 */ }
          };
          // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
          //
          // 顺带把「客户端提前断开」单独记一笔：MCP 客户端（mcp-snowluma-safe.js 的
          // agentApiLongPoll）有自己的看门狗，预算到点就本地抛 `等待超时（Ns）` 并掐断连接。
          // 那条错误只存在于模型侧，桥接日志里原来一点痕迹都没有 —— 出问题根本查不下去。
          // 正常返回时这行会先被下面的 finishWait() 调用删掉租约（lease 不匹配），所以只有
          // 「请求挂到客户端放弃」这一种情况才会落到这里。
          const finishWait = () => {
            if (activeWaits.get(leaseKey) !== leaseStamp) return;
            activeWaits.delete(leaseKey);
            const waitedMs = Date.now() - leaseStamp;
            let wp = '';
            try { wp = `（客户端预算 timeoutMs=${Math.round(Number(body.timeoutMs) || 0)}ms quietMs=${Math.round(Number(body.quietMs) || 0)}ms purpose=${String(body.purpose || 'messages')}）`; } catch { /* body 尚未解析 */ }
            log(`[wait] 客户端提前断开（未收到响应）：${key} 已等 ${Math.round(waitedMs / 1000)}s${wp}`);
            // 并把"已并入的等待"放掉，否则并入方会一直挂在这儿（比 429 更糟）。
            settleShared({ ok: false, error: '前一次等待被发起方中断（连接断开），请重新调用 qq_wait_for_messages' });
          };
          req.on('close', finishWait);
          // 响应关闭也兜底清租约：handler 中途抛错时由外层 catch 回一个 JSON，
          // 那条路径不会经过下面的 finishWait()，会留下 15 分钟的假 429。
          res.on('close', finishWait);
          const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
          const suggestedQuietMs = Math.max(suggestQuietMsV2(st), minQuietAfterNewMs);
          const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
          // 收到新消息后至少再等 minQuietAfterNewMs（默认 10 秒），防止抢话；
          // 即使 AI 传了 quietMs=0，也会被抬升到最小静默窗口。
          // 同时给 quietMs 加上限，避免被模型/群友诱导导致 HTTP handler 长时间挂起。
          const maxQuietMs = Math.max(minQuietAfterNewMs, Math.min(120000, Number(waitCfg.maxMs) || 600000));
          const quietMs = Math.min(maxQuietMs, Math.max(minQuietAfterNewMs, Math.round(rawQuietMs) || 0));
          if (st.pendingWakeTimer) {
            clearTimeout(st.pendingWakeTimer);
            st.pendingWakeTimer = null;
          }
          cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
          // A reply wait must also include messages received while the model
          // was reading/thinking after its snapshot, before this HTTP request.
          const requestSeq = st.lastUnreadSeq || 0;
          const baseline = replyWait && (v2ToolEnabled('getUnread') || v2ToolEnabled('getRecent')) ? readThroughSeqV2(st) : requestSeq;
          const start = Date.now();
          let arrived = false;
          let lastNewAt = 0;
          let aborted = false;
          req.on('close', () => { aborted = true; });
          if (replyWait) {
            const incomingAt = () => {
              const value = Number(st.lastIncomingAt);
              return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
            };
            lastNewAt = incomingAt();
            let observedSeq = st.lastUnreadSeq || 0;
            // Batch delay and model reading time already count towards quiet.
            // New arrivals restart quiet, but timeoutMs remains a hard budget.
            while (!aborted && Date.now() - start < timeoutMs) {
              if ((st.lastUnreadSeq || 0) !== observedSeq) {
                observedSeq = st.lastUnreadSeq || 0;
                lastNewAt = incomingAt();
              }
              const remaining = quietMs - (Date.now() - lastNewAt);
              if (remaining <= 0) break;
              await sleep(Math.max(1, Math.min(100, remaining, timeoutMs - (Date.now() - start))));
            }
            // A message may arrive during the final sleep, exactly at timeout.
            // Its timestamp must still invalidate the previous quiet window.
            lastNewAt = incomingAt();
            arrived = (st.lastUnreadSeq || 0) > baseline;
          } else while (Date.now() - start < timeoutMs && !aborted) {
            let nowSeq = st.lastUnreadSeq || 0;
            if (nowSeq - baseline >= minNew) {
              arrived = true;
              lastNewAt = Date.now();
              // 已等到新消息：继续等到“最后一条新消息之后 quietMs 内不再有新消息”再返回。
              // 这里不再受原始 timeoutMs 限制，确保对方可能连续发消息时不会抢话。
              while (Date.now() - lastNewAt < quietMs && Date.now() - start < timeoutMs + maxQuietMs + 5000 && !aborted) {
                if ((st.lastUnreadSeq || 0) > nowSeq) {
                  nowSeq = st.lastUnreadSeq || 0;
                  lastNewAt = Date.now();
                }
                await sleep(200);
              }
              break;
            }
            await sleep(300);
          }
          const waitedMs = Date.now() - start;
          if (socialV2.conversations.get(canonicalV2Key(key)) !== st ||
              (req.headers['x-agent-token'] && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
                || !agentTokenOk(key, req.headers['x-agent-token']) || !v2SessionAllowed(key) || !v2ToolEnabled('waitMessages')))) {
            finishWait();
            const resetPayload = { ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' };
            settleShared(resetPayload);
            sendJson(resetPayload, 403);
            return;
          }
          const preSleepWaitMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
          // 闸门状态只算一次：既用于 preSleepWaitRemainingMs，也用于下面直接告诉模型"现在能不能收尾"。
          const preSleepBlocked = preSleepWaitBlockedV2(st);
          const preSleepRemainingMs = preSleepBlocked
            ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
            : 0;
          // 这次等待「算不算沉睡前观察」：闸门只认单次 timeoutMs ≥ 观察窗口的调用。
          // 实测踩过：模型用 timeoutMs=90000 等了 90 秒，以为完成了观察，结果闸门不认，
          // 只能再补一次 180 秒 —— 白花一轮。所以要在返回里把这件事说破，而不是让它自己悟。
          const preSleepCountsAsObservation = !replyWait && timeoutMs >= preSleepWaitMs;
          const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
          // 判断这次等待是否是“沉睡前观察尝试”：AI 明确请求等满观察窗口（默认 5 分钟）。
          // 只有这种尝试里等到新消息，才会把“已观察并看到新消息”标记下来，允许 AI 看过新消息后直接决定不参与并沉睡。
          const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
          // 只有“没等到新消息且总时长达到观察窗口”或“最后一条新消息之后安静满了观察窗口”才算满足沉睡前等待；
          // 不能因为总时长到了但最后一条消息才刚过 10 秒就误判满足。
          const preSleepSatisfiedNow = !replyWait && (!arrived
            ? waitedMs >= preSleepWaitMs
            : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
          if (preSleepSatisfiedNow) {
            st.preSleepWaitSatisfiedAt = Date.now();
            st.preSleepWaitObservedAt = 0;
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait && !arrived) {
            // 短等待不累计：必须单次等满观察窗口（或实际安静时间已足够时由 preSleepWaitBlockedV2 放行）
            st.preSleepWaitAccumMs = 0;
          } else if (!replyWait) {
            // 等待期间有新消息：
            // - 如果这是一次 5 分钟沉睡前观察尝试，则标记“已观察”，AI 看过 newMessages 后可自行决定是否参与；
            // - 否则只清空累计，不算完成沉睡前观察。
            if (preSleepAttempt) {
              st.preSleepWaitObservedAt = Date.now();
            }
            st.preSleepWaitAccumMs = 0;
          }
          if (!replyWait) saveSocialV2State();
          // Each buffer is governed by its own tool switch: the unread buffer by
          // getUnread, the recent buffer by getRecent. A disabled switch must not leak
          // through either newMessages or the watermark, so the buffer is dropped
          // before arrival is judged -- not filtered afterwards.
          const history = replyWait
            ? [...(v2ToolEnabled('getUnread') ? st.unread : []),
              ...(v2ToolEnabled('getRecent') ? st.recentMessages : [])]
            : (Array.isArray(st.recentMessages) ? st.recentMessages : []);
          // ── 漏消息窗口（2026-10-18 修）──────────────────────────────────
          //
          // 旧实现按 `seq > baseline` 取"本次等待期间新到的"，而 baseline 对普通等待是
          // **请求开始时的 lastUnreadSeq**。于是「模型思考/发消息那几秒里到达的消息」
          // 永远落在窗口外：本次不返回、下次请求的 baseline 已经越过它们 ⇒ 既没展示给模型，
          // 也没进 readThroughSeq（连续游标）⇒ 水位从此卡死。
          // 实测：会话末段 readThroughSeq 钉在 185，可模型已经看过 205，
          // 之后每次等待都要多读一次 unread 才能收尾；期间有人 @ 也完全没进本回合。
          //
          // 现在按**已读过水位**取：凡是没有进入 readThroughSeq 的消息，一律补给它。
          // `arrived` 仍按 requestSeq 判（"有没有新动静"语义不变），所以等待不会变成忙轮询；
          // 只要这次确实返回了，返回的就是「从水位起连续的一段」，模型据此能正常推进水位。
          const watermarkAtRequest = readThroughSeqV2(st);
          const pendingFloor = Math.min(baseline, watermarkAtRequest);
          const fullPending = [...new Map(history
            .filter((m) => m && !m.isSelf && (m.seq || 0) > pendingFloor)
            .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
          // 有上限：一次倒 30 条旧账会把上下文挤爆。**必须从最老的开始取**（连续，
          // 水位才推得动）；被截断时 partial=true，提示模型用 unread 工具续读。
          const waitCap = Math.min(100, Math.max(12, Number(cfg.socialV2?.context?.unreadLimit) || 30));
          const pending = fullPending.length > waitCap ? fullPending.slice(0, waitCap) : fullPending;
          const pendingTruncated = fullPending.length > pending.length;
          // `arrived` is recomputed against what this request may actually hand over,
          // so a suppressed buffer cannot report an arrival it is not allowed to show.
          const newMessages = replyWait ? pending : (arrived ? pending : []);
          const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
          const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
            : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
          const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
          const waitPayload = {
            ok: true,
            key,
            purpose: replyWait ? 'reply' : 'messages',
            arrived,
            quiet,
            quietMs,
            suggestedQuietMs,
            speakerLikelyDone: quiet,
            lastMessageUnfinished,
            timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
            waitedMs,
            preSleepWaitSatisfied: preSleepSatisfiedNow,
            preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
            // 补发被上限截断时告诉模型「还有更老的没给」，它才知道要用 unread(afterSeq=readThroughSeq) 续读。
            ...(pendingTruncated ? { partial: true } : {}),
            // A reply check has no sleep countdown; showing one here suggests
            // the model should complete sleep observation before its first reply.
            ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
            // ── 直接说「现在能不能收尾、该怎么收」 ────────────────────────────
            //
            // 为什么不能只给 preSleepWaitRemainingMs 让模型自己解读：实测它会用一次
            // timeoutMs=90000 的等待去凑 180 秒的观察窗口（闸门根本不认），然后再补一次 180 秒，
            // 白花一轮。这里把闸门的判断结果和**该发的参数**直接写给它，
            // 并且**只在闸门真的放行时**才说「可以收尾」——绝不诱导它提前设置潜水
            // （那会被桥接 400 拒绝，反而更慢）。
            ...(!replyWait ? {
              canSleepNow: !preSleepBlocked,
              countsAsObservation: preSleepCountsAsObservation,
              hint: preSleepBlocked
                ? `还不能收尾：还需约 ${Math.ceil(preSleepRemainingMs / 1000)} 秒没有新消息。要完成沉睡前观察，请用 qq_wait_for_messages(timeoutMs=${preSleepWaitMs}) 一次等满——更短的 timeoutMs 不算观察，满足不了闸门（本次 ${Math.round(timeoutMs)}ms ${preSleepCountsAsObservation ? '达标' : '不达标'}）。`
                : '现在可以直接收尾：qq_mark_read(throughSeq=已读水位) 或 qq_set_wake_config(throughSeq=已读水位, config=…)。不用再等一轮。'
            } : {}),
            newMessages,
            readThroughSeq,
            unreadCount: st.unread.length
          };
          // 正常收尾必须：先交付结果给「并入方」，再清租约，最后才发响应。
          // 顺序反了会让并入方拿到 finishWait 里的"已中断"错误（那只是断开路径的兜底）。
          settleShared(waitPayload);
          if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey);
          log(`[wait] ${key} 结束 purpose=${replyWait ? 'reply' : 'messages'} 用时 ${Math.round((Date.now() - leaseStamp) / 1000)}s arrived=${arrived} quiet=${quiet} 可收尾=${preSleepSatisfiedNow}`);
          sendJson(waitPayload);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/check-send') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const tool = String(body.tool ?? '').trim();
          const token = String(body.token ?? '').trim();
          if (!key || !tool || !token) {
            sendJson({ ok: false, error: 'key/tool/token 不能为空' }, 400);
            return;
          }
          if (!agentTokenOk(key, token)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          if (!v2SessionAllowed(key)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
          const flag = flagMap[tool];
          if (!flag) {
            sendJson({ ok: false, error: 'tool 必须是 sendGroup/sendPrivate/reply' }, 400);
            return;
          }
          if (!v2ToolEnabled(flag)) {
            sendJson({ ok: false, error: `工具未启用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
            return;
          }
          sendJson({ ok: true, key, tool });
          return;
        }
        // ── Token 用量 / 花费（控制台专用） ──────────────────────────────────
        // 路径刻意不放在 /api/socialV2/ 下：那一整个前缀对持有 x-agent-token 的
        // QQ 侧 AI 是放行的（见上方 agentAllowed 白名单），而跨群花费属于管理信息，
        // 不应让某个群里的 AI 读到别的群烧了多少钱。这里再显式拒绝一次做双保险。
        if (url.pathname === '/api/tokens/summary' || url.pathname.startsWith('/api/tokens/')) {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats() });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
            const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
            const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
            sendJson(tokenLedger.series({ hours, maxBuckets }));
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
            const key = String(url.searchParams.get('key') ?? '').trim();
            const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
            const detail = tokenLedger.conversation(key, { turnLimit: limit });
            if (!detail) { sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404); return; }
            sendJson(detail);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
            sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit) });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
            tokenLedger.reset();
            log('控制台：token 用量账本已重置');
            sendJson({ ok: true });
            return;
          }
          sendJson({ ok: false, error: 'not found' }, 404);
          return;
        }
        // ── 工具调用日志 ─────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/tool-log') {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
          sendJson({ ok: true, entries: readToolLog(limit) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/tool-log/clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
          log('控制台：工具调用日志已清空');
          sendJson({ ok: true });
          return;
        }
        // ── 反馈 / 自己消息 / 消息详情 / 活跃成员 ────────────────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/feedback') {
          sendJson({ ok: true, entries: readFeedbackEntries() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback-clear') {
          if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
          atomicWriteJson(FEEDBACK_FILE, []);
          log('控制台：清空 AI 反馈');
          sendJson({ ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
          const rawMessage = String(body.message ?? '').trim();
          if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：qq_report_feedback' }, 403); return; }
          // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
          const fNow = Date.now();
          const fTimes = feedbackTimes.get(key) || [];
          const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
          const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
          if (fRecentMinute >= 5 || fRecentHour >= 20) {
            sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
            return;
          }
          fTimes.push(fNow);
          feedbackTimes.set(key, fTimes.slice(-100));
          const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
          const message = truncateText(rawMessage, maxLength);
          appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
          log(`[reserved2] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
          appendActivity(`${key} [reserved2] AI 反馈 [${level}]：${message.slice(0, 80)}`);
          if (cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && cfg.ownerQQ) {
            log(`[reserved2] 错误级反馈，可通知 owner ${cfg.ownerQQ}（当前仅记录日志）`);
          }
          sendJson({ ok: true, key, level, message });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMyRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_my_recent_messages' }, 403); return; }
          const st = getSocialV2State(key);
          const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
          sendJson({ ok: true, key, messages: mine, readThroughSeq: readThroughSeqV2(st) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/record-sent') {
          // 内部接口不对外开放：防止持有会话 token 的调用方伪造“我说过…”的历史记录。
          sendJson({ ok: false, error: '该接口仅桥接内部使用，不接受外部调用' }, 403);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/message-detail') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getMessageDetail')) { sendJson({ ok: false, error: '工具未启用：qq_get_message_detail' }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          try {
            const st = getSocialV2State(key);
            const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
            const forwardFields = found ? {
              forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
              hasForward: !!found.hasForward
            } : {};
            let info = null;
            // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
            if (found && found.messageId && String(found.messageId) !== messageId) {
              info = {
                sender: String(found.sender || ''),
                text: String(found.text || found.plain || '').slice(0, 200),
                userId: found.userId ? String(found.userId) : null,
                messageId: String(found.messageId),
                seq: found.seq
              };
            } else {
              info = await resolveReplyInfo(kind, id, messageId);
              if (!info && found) {
                info = {
                  sender: String(found.sender || ''),
                  text: String(found.text || found.plain || '').slice(0, 200),
                  userId: found.userId ? String(found.userId) : null,
                  messageId: found.messageId ? String(found.messageId) : null,
                  seq: found.seq
                };
              }
            }
            // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
            if (info && found) Object.assign(info, forwardFields);
            // 正文本就是 200 字符预览；显式告知截断，避免模型把预览当成全文。
            if (info) info.textTruncated = String(info.text ?? '').length >= 200;
            sendJson({ ok: true, key, messageId, info });
          } catch (error) {
            sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const id = String(url.searchParams.get('id') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return; }
          if (currentMode !== 'reserved2') {
            sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
            return;
          }
          if (!agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
            return;
          }
          if (!agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const num = Number(keyMatch[2]);
          if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          if (!v2ToolEnabled('getForwardMsg')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
            return;
          }
          // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
          const st = getSocialV2State(key);
          const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
          const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
          if (!seenInRecent && !seenInUnread && !seenInMemory) {
            sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
            return;
          }
          try {
            const data = await bot.raw('get_forward_msg', { id });
            const formatted = formatForwardResponse(data);
            const remember = (fid) => {
              if (!fid) return;
              let set = seenForwardIds.get(key);
              if (!set) {
                set = new Set();
                seenForwardIds.set(key, set);
              }
              set.add(fid);
              if (set.size > 1000) {
                for (const old of set) {
                  set.delete(old);
                  if (set.size <= 1000) break;
                }
              }
            };
            // 把本层出现的嵌套 forward id 登记为“本会话已见过”，AI 后续可直接再次读取。
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) remember(fid);
            }
            // 抓取嵌套转发的前几条作为预览，让 AI 不需要二次调用也能先看到内容。
            const nestedPreviews = [];
            const nestedIds = [];
            const seenNested = new Set();
            for (const m of formatted.messages || []) {
              for (const fid of m.nestedForwardIds || []) {
                if (!seenNested.has(fid) && nestedIds.length < 5) {
                  seenNested.add(fid);
                  nestedIds.push(fid);
                }
              }
            }
            for (const fid of nestedIds) {
              try {
                const ndata = await bot.raw('get_forward_msg', { id: fid });
                const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
                for (const nm of nfmt.messages || []) {
                  for (const nfid of nm.nestedForwardIds || []) remember(nfid);
                }
                nestedPreviews.push({ id: fid, ...nfmt });
              } catch (error) {
                log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
                nestedPreviews.push({ id: fid, error: '嵌套转发读取失败' });
              }
            }
            // 把本层出现的媒体登记为「本会话确实见过」，供 qq_get_forward_media 取图。
            // 与 seenForwardIds 是同一套思路：只允许取回本会话见过的转发内容。
            rememberForwardMedia(key, formatted.messages || []);
            sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
          } catch (error) {
            log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const requestedMedia = Array.isArray(body.media) ? body.media : [];
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getForwardMsg')) { sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403); return; }
          if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return; }
          if (body.media != null && !Array.isArray(body.media)) { sendJson({ ok: false, error: 'media 必须是数组' }, 400); return; }
          if (requestedMedia.length > MAX_MEDIA_COUNT) { sendJson({ ok: false, error: `media 数量超限（最多 ${MAX_MEDIA_COUNT} 项）` }, 400); return; }
          // ── 只允许取回「本会话确实见过的」转发媒体 ────────────────────────────
          //
          // 原来这里直接把请求体的 media 交给 fetchMediaData()，而它会按 item.url /
          // item.file 真的去下载。于是模型（或被注入的群友文本）可以**凭空编一个 URL**
          // 让桥接去抓 —— 转发媒体的读取本该只覆盖"这条转发里确实有的图"，
          // 而不是"调用方说它有什么"。
          //
          // 与 qq_get_forward_msg 的 seenForwardIds 校验是同一套边界：那个校验保证
          // "只能读本会话见过的 forward id"，这个保证"只能取本会话见过的媒体"。
          // 登记发生在 qq_get_forward_msg 成功返回时（rememberForwardMedia）。
          const refs = forwardMediaRefs.get(canonicalV2Key(key));
          const media = [];
          for (const requested of requestedMedia) {
            const ref = forwardMediaKey(requested);
            const record = ref && refs?.get(ref);
            if (!record || record.until <= Date.now()) {
              sendJson({ ok: false, error: '媒体不在当前会话已读取的转发节点中' }, 403);
              return;
            }
            media.push({ ...record.media });
          }
          if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, key, media, images });
          } catch (error) {
            log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
            sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_active_members' }, 403); return; }
          const st = getSocialV2State(key);
          const map = new Map();
          for (const m of st.recentMessages) {
            if (!m || m.isSelf) continue;
            const uid = m.userId ? String(m.userId) : '';
            const key2 = uid || String(m.sender || '未知');
            const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
            if (!cur.userId && uid) cur.userId = uid;
            cur.count += 1;
            if (m.time > cur.lastTime) cur.lastTime = m.time;
            if (m.isOwner) cur.isOwner = true;
            map.set(key2, cur);
          }
          const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
          // ── 隐私分级：QQ 号与管理员身份默认不给 agent ────────────────────────
          //
          // `userId`（QQ 号）与 `isOwner`（谁是管理员）都是**标识性信息**：模型拿到之后
          // 既能把它们写进别的会话（见表情备注/黑话那条跨会话信息流），也能在群里
          // 报出来。而 agent 用这两个字段的场景其实很窄 —— 主要就是 `atUserId` 点名，
          // 那个可以直接用 `sender`（群名片）让模型自己对应。
          //
          // 因此默认只返回群名片；确实需要（例如要让模型按 QQ 号点名）时由
          // `socialV2.privacy.exposeUserId = true` 显式打开。
          // 控制台（无 x-agent-token）不受影响 —— 操作者本来就能看到这些。
          sendJson({ ok: true, key, members: agentMemberView(members, !!req.headers['x-agent-token']) });
          return;
        }
        // ── 群成员列表（v2 读工具；替代只有 closed-agent 才能用的旧只读工具）────────
        //
        // 为什么需要这一条：qq-chat-v2 预设第 6 条明确要求「QQ 号从 qq_get_group_members 的
        // user_id 拿」，但旧版是无令牌工具、在 reserved2 下必然 403 —— 模型被自己的提示词
        // 引到一个永远失败的工具上（实测 turn10 白烧一步）。这里给它一个带会话令牌的 v2 形态。
        if (req.method === 'GET' && url.pathname === '/api/socialV2/group-members') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          const groupMatch = /^group:(\d+)$/.exec(key);
          if (!groupMatch) { sendJson({ ok: false, error: '群成员只能按 group:群号 查询' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          // ⚠️ 白名单/模式判定**不能**挂在「有令牌」条件里：closed-agent 的代理调用本来就不带令牌
          // （它走的是操作者路径），只按 header 判断会让它拿任意群号去枚举成员 ——
          // 那正是旧 qq_get_group_members 明确防住的事（先 legacyReadToolAllowed 再 isAllowed）。
          //
          // 也不能直接用 v2SessionAllowed：它的 closed-agent 分支只放行 `private:<ownerQQ>`，
          // 于是「管理员在私聊里让 AI 看看某群成员」会 403 —— 那是旧工具本来支持的能力，
          // 属于这次改动不该带走的回归。所以 closed-agent 下按**同样严格的白名单**放行群读取。
          const groupMembersAllowed = currentMode === 'closed-agent'
            ? allowed('group', Number(groupMatch[1]), cfg)
            : v2SessionAllowed(key);
          if (!groupMembersAllowed) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('getGroupMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_group_members' }, 403); return; }
          const groupId = Number(groupMatch[1]);
          try {
            let response;
            try {
              response = await bot.request('get_group_member_list', { group_id: groupId });
            } catch (wsError) {
              // 与表情库同步同一条原则：WS 挂了不代表网关挂了，读接口走 HTTP 兜底。
              response = await onebotHttpAction('get_group_member_list', { group_id: groupId });
            }
            const payload = response && typeof response === 'object' && response.data !== undefined ? response.data : response;
            const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
            if (!raw) { sendJson({ ok: false, error: '网关返回的成员列表格式异常，已拒绝' }, 502); return; }
            const members = raw.slice(0, limit).map((m) => ({
              userId: m?.user_id != null ? String(m.user_id) : '',
              nickname: truncateText(String(m?.nickname ?? ''), 40),
              card: truncateText(String(m?.card ?? ''), 40),
              ...(m?.role ? { role: String(m.role) } : {})
            })).filter((m) => m.userId);
            sendJson({ ok: true, key, count: raw.length, returned: members.length, truncated: raw.length > members.length, members });
          } catch (error) {
            log(`群成员查询失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `获取群成员失败：${error?.message ?? error}` }, 500);
          }
          return;
        }
        if (url.pathname === '/api/study/note' && (req.method === 'GET' || req.method === 'POST')) {
          const body = req.method === 'POST' ? await readBody() : {};
          const action = String(body.action || url.searchParams.get('action') || (req.method === 'POST' ? 'add' : 'list')).trim() || 'add';
          if (action === 'add') {
            const entry = appendStudyNote(body);
            if (!entry) { sendJson({ ok: false, error: 'topic 和 note 至少填一个' }, 400); return; }
            sendJson({ ok: true, action, entry, count: readStudyNotes().length });
            return;
          }
          const q = String(body.query || url.searchParams.get('q') || '').trim().toLowerCase();
          let list = readStudyNotes();
          if (q) list = list.filter((n) => (String(n.topic || '') + ' ' + String(n.note || '') + ' ' + ((n.tags || []).join(' '))).toLowerCase().includes(q));
          const limit = Math.min(200, Math.max(1, Number(body.limit || url.searchParams.get('limit')) || 50));
          sendJson({ ok: true, action, query: q, count: list.length, notes: list.slice(-limit).reverse() });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-append') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
          if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_append' }, 403); return; }
          const st = getSocialV2State(key);
          const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
          appendMemoryV2(st, category, content, extra, scope);
          saveSocialV2State(); // 记忆写完立刻落盘：以前这里不存，进程被杀就丢
          sendJson({ ok: true, key, category, scope, content, memory: formatMemoryV2(st, scope) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-update') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const oldContent = String(body.oldContent ?? '').trim();
          const target = redactKnownTokensOnly(String(body.target ?? '').trim());
          const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
          const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
          const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
          const cleanNewExtra = {
            ...newExtra,
            pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
            participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
            motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
            target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
          };
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_*' }, 403); return; }
          const st = getSocialV2State(key);
          const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
          const mem = memoryBucketOf(st, scope);
          if (category === 'activeTopic' && Array.isArray(mem.activeTopics)) {
            const idx = mem.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeTopic' }, 404); return; }
            if (newContent !== undefined) mem.activeTopics[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.pendingQuestion !== undefined) mem.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
            if (Array.isArray(cleanNewExtra.participants)) mem.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
          } else if (category === 'pendingThought' && Array.isArray(mem.pendingThoughts)) {
            const idx = mem.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
            if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingThought' }, 404); return; }
            if (newContent !== undefined) mem.pendingThoughts[idx].text = newContent.slice(0, 200);
            if (cleanNewExtra.motivation !== undefined) mem.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
            if (cleanNewExtra.expiresAtMs !== undefined) mem.pendingThoughts[idx].expiresAt = Date.now() + Math.max(0, Number(cleanNewExtra.expiresAtMs) || 0);
          } else if (category === 'memberImpression' && mem.memberImpressions && typeof mem.memberImpressions === 'object') {
            const oldTarget = target;
            if (['__proto__', 'constructor', 'prototype'].includes(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            // 必须命中**已有**条目（own property）：否则任意 target 都能凭空建一条，
            // 而 'toString'/'valueOf' 这类名字会从 Object.prototype 上取到继承来的函数，
            // 往函数对象上写 traits —— JSON.stringify 又会把它整个丢掉（静默数据丢失）。
            if (!Object.prototype.hasOwnProperty.call(mem.memberImpressions, oldTarget)) {
              sendJson({ ok: false, error: '找不到要编辑的群友印象（新印象请用 qq_memory_append 添加）' }, 404);
              return;
            }
            const im = mem.memberImpressions[oldTarget];
            const newTarget = String(cleanNewExtra.target || oldTarget).trim().slice(0, 64);
            if (!newTarget || ['__proto__', 'constructor', 'prototype'].includes(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
            if (newContent !== undefined) {
              im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
            }
            if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
            if (newTarget !== oldTarget) delete mem.memberImpressions[oldTarget];
            mem.memberImpressions[newTarget] = im;
            // 与控制台/AI 的 append 路径保持一致：条目数上限 50，超了按 lastSeenAt 淘汰最旧，
            // 否则 memory-update 能无限塞名字（每次 1MB 请求 → 状态文件与每轮 prompt 一起膨胀）。
            const impressionEntries = Object.entries(mem.memberImpressions);
            if (impressionEntries.length > 50) {
              impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
              for (let i = 0; i < impressionEntries.length - 50; i += 1) delete mem.memberImpressions[impressionEntries[i][0]];
            }
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, scope, memory: formatMemoryV2(st, scope) });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/socialV2/memory') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const category = String(url.searchParams.get('category') ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_query' }, 403); return; }
          const st = getSocialV2State(key);
          const wantScope = String(url.searchParams.get('scope') ?? '').trim().toLowerCase();
          // 控制台「两槽全看」用 scope=all（只读，不改任何东西）。
          if (wantScope === 'all') {
            sendJson({
              ok: true,
              key,
              category,
              scope: 'all',
              formatted: '',
              raw: { owner: memoryBucketSnapshot(st, 'owner'), guest: memoryBucketSnapshot(st, 'guest') }
            });
            return;
          }
          const scope = memoryScopeFor(key, req.headers['x-agent-token'], wantScope);
          const mem = memoryBucketOf(st, scope);
          const raw = {
            activeTopics: mem.activeTopics.slice(-20),
            pendingThoughts: mem.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20),
            memberImpressions: { ...mem.memberImpressions }
          };
          if (category === 'activeTopic') {
            raw.pendingThoughts = [];
            raw.memberImpressions = {};
          } else if (category === 'pendingThought') {
            raw.activeTopics = [];
            raw.memberImpressions = {};
          } else if (category === 'memberImpression') {
            raw.activeTopics = [];
            raw.pendingThoughts = [];
          }
          sendJson({ ok: true, key, category, scope, formatted: formatMemoryBucketV2(raw), raw });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-remove') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          const content = String(body.content ?? '').trim();
          const target = String(body.target ?? '').trim();
          if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
          if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return; }
          if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
          if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_remove' }, 403); return; }
          const st = getSocialV2State(key);
          const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
          const mem = memoryBucketOf(st, scope);
          if (category === 'activeTopic' && Array.isArray(mem.activeTopics)) {
            mem.activeTopics = mem.activeTopics.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'pendingThought' && Array.isArray(mem.pendingThoughts)) {
            mem.pendingThoughts = mem.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
          } else if (category === 'memberImpression' && mem.memberImpressions && typeof mem.memberImpressions === 'object') {
            delete mem.memberImpressions[target];
          }
          saveSocialV2State();
          sendJson({ ok: true, key, category, scope, memory: formatMemoryV2(st, scope) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-clear') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const category = String(body.category ?? '').trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (category && !['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_clear' }, 403); return; }
          const st = getSocialV2State(key);
          const clearScope = String(body.scope ?? '').trim().toLowerCase();
          const clearOne = (bucket) => {
            if (!category || category === 'activeTopic') bucket.activeTopics = [];
            if (!category || category === 'pendingThought') bucket.pendingThoughts = [];
            if (!category || category === 'memberImpression') bucket.memberImpressions = {};
          };
          // scope=all 只给控制台「两槽一起清」用；智能体照常只清自己那一槽。
          if (clearScope === 'all') {
            for (const name of ['owner', 'guest']) clearOne(memoryBucketOf(st, name));
            saveSocialV2State();
            sendJson({ ok: true, key, category: category || 'all', scope: 'all', memory: '' });
            return;
          }
          const scope = memoryScopeFor(key, req.headers['x-agent-token'], clearScope);
          clearOne(memoryBucketOf(st, scope));
          saveSocialV2State();
          sendJson({ ok: true, key, category: category || 'all', scope, memory: formatMemoryV2(st, scope) });
          return;
        }
        // ── 二代黑话学习（reserved2）：AI 查询/提交黑话候选 ─────────────────
        if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未启用：qq_slang_query' }, 403); return; }
          const list = confirmedSlangListV2(key).filter((e) => {
            if (!q) return true;
            return e.content.toLowerCase().includes(q)
              || e.meaning.toLowerCase().includes(q)
              || e.usage.toLowerCase().includes(q)
              || e.example.toLowerCase().includes(q);
          });
          sendJson({
            ok: true,
            key,
            total: list.length,
            entries: list,
            block: buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8, key)
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
          const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
          if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
          if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
          if (req.headers['x-agent-token'] && !v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未启用：qq_slang_submit' }, 403); return; }
          if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return; }
          if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return; }
          if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return; }
          if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return; }
          const scope = canonicalV2Key(key);
          if (!scope) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
          const existing = slangEntries.find((e) => e.content === content && normalizeSlangScope(e.scope) === scope);
          if (existing) {
            if (existing.status === SLANG_STATUS.CONFIRMED) {
              sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
              return;
            }
            if (existing.status === SLANG_STATUS.REJECTED) {
              sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
              return;
            }
            // candidate：累计出现次数并追加语境证据
            existing.count = (Number(existing.count) || 0) + 1;
            if (context) {
              existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
            }
            existing.updatedAt = new Date().toISOString();
            saveSlangStore();
            if (cfg.slang?.autoResearch !== false) {
              const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
              if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
                queueSlangTask(() => runSlangResearch([existing]));
              }
            }
            log(`[reserved2] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
            sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
            return;
          }
          const entry = createSlangEntry({
            content,
            source: 'ai',
            status: SLANG_STATUS.CANDIDATE,
            // 归属到提交它的那个会话：黑话的含义/语境来自该群聊天记录，不该注入别的会话。
            scope,
            evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
          });
          slangEntries.push(entry);
          saveSlangStore();
          if (cfg.slang?.autoResearch !== false) {
            queueSlangTask(() => runSlangResearch([entry]));
          }
          log(`[reserved2] AI 提交黑话候选「${content}」(${key})`);
          appendActivity(`${key} [reserved2] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
          sendJson({ ok: true, entry: publicSlangEntry(entry) });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/authorize/read') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const token = String(body.token ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!token || !agentTokenOk(key, token)) {
            // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
            // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
            // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
            sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          sendJson({ ok: true, key });
          return;
        }
        // ── 图片/表情查询端点（MCP qq_get_message_images 走这里） ────────────
        // ── 网页正文抓取（贴吧/小红书这类必须过 JS 挑战的站点） ────────────────
        // 没有智能体令牌的调用会被上面的集中关卡挡掉（这个路径不在免令牌白名单里），
        // 所以这里不再重复做 token 判定；URL 的内网/凭据拦截在 web-read.js 里做。
        if (req.method === 'POST' && url.pathname === '/api/web/read') {
          const body = await readBody();
          const target = String(body?.url ?? '').trim();
          if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
          const result = await readPage(target, {
            maxChars: body?.maxChars,
            render: body?.render !== false,

            profileDir: path.join(STATE_DIR, 'web-read-profile'),
            cookiesFile: body?.cookiesFile || defaultCookiesFileFor(target)

          });
          if (!result.ok) {
            log(`[web-read] 失败 ${target.slice(0, 140)}：${result.error || '未知错误'}`);
            sendJson({ ok: false, error: result.error || '抓取失败', via: result.via, note: result.note }, 502);
            return;
          }
          log(`[web-read] 成功 ${result.via}｜${result.chars} 字｜${target.slice(0, 140)}`);
          sendJson(result);
          return;
        }

        // ── 真人式刷站：真 Chrome + 真 cookie + 真滚动 + 抓它自己发的 XHR + 截图 ──
        // 为什么不逆签名：a_bogus / x-s 都是页面自己的 JS 用你的 cookie 现场算的，
        // CDP 的 Network.responseReceived 能看到它已经签好的响应体，白拿。
        if (req.method === 'POST' && url.pathname === '/api/web/browse') {
          const body = await readBody();
          const target = String(body?.url ?? '').trim();
          if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
          const browser = findBrowser();
          if (!browser) { sendJson({ ok: false, error: '没找到 Chrome/Edge，刷不了' }, 502); return; }
          const scrolls = Math.max(1, Math.min(20, Number(body?.scrolls) || 8));
          // 4 分钟内刚搜过同一个东西：直接把上次的结果给他，省得又去撞抖音的限流。
          const cacheDir0 = path.join(STATE_DIR, 'wb-cache');
          const cacheFile0 = path.join(cacheDir0, crypto.createHash('sha1').update(String(target) + '|' + String(scrolls)).digest('hex').slice(0, 16) + '.json');
          try {
            const c0 = JSON.parse(fs.readFileSync(cacheFile0, 'utf8'));
            const ageMs = Date.now() - Number(c0.at || 0);
            const c0Items = Array.isArray(c0.items) ? c0.items : [];
            if (ageMs < 4 * 60 * 1000 && c0Items.some((x) => x.site === '抖音搜索')) {
              log(`[browse] 缓存命中（${Math.round(ageMs / 1000)}s 前搜的）｜${c0Items.length} 条`);
              sendJson({
                ok: true,
                url: c0.url,
                title: c0.title,
                secs: 0,
                injected: 0,
                textLen: 0,
                note: '刚搜过同一个关键词，直接给你几分钟前那批结果',
                cached: true,
                captcha: null,
                apiCount: 0,
                text: '',
                items: c0Items.slice(0, 120),
                shots: []
              });
              return;
            }
          } catch {}
          // 关键：profile 要按站点/账号复用，不能每次开一个全新的浏览器。
          // 实测「每次都换新 profile」会被抖音当成新设备 → 静默拦搜索结果（过码也没用）；
          // 复用同一个 profile 后第一次建信任，之后搜同一关键词 9~10 秒就出 19~20 条。
          const ckFile = body?.cookiesFile || defaultCookiesFileFor(target);
          const profileKey = String(path.basename(String(ckFile || target || 'web'))).replace(/[^\w.-]+/g, '_').replace(/\.txt$/i, '') || 'web';
          const profileDir = path.join(STATE_DIR, 'wb-profile-' + profileKey);
          const browseOpts = { cookiesFile: ckFile, profileDir, scrolls, profileUnique: false, screenshot: true, timeoutMs: 90000 };
          // 这个 profile 还没在抖音眼里「正常浏览」过时，先回首页逛一圈攒点痕迹，
          // 否则第一次搜索多半被静默拦（过码也没用）。攒够了就记在 wb-trust-<key>.json 里，24 小时内不再热身。
          const trustFile = path.join(STATE_DIR, 'wb-trust-' + profileKey + '.json');
          let trustedAt = 0;
          try { trustedAt = Number(JSON.parse(fs.readFileSync(trustFile, 'utf8')).at) || 0; } catch {}
          const needWarm = Date.now() - trustedAt > 24 * 3600 * 1000;
          if (needWarm && /^https?:\/\//i.test(target)) {
            try {
              const u = new URL(target);
              const home = u.origin + (/douyin\.com$/i.test(u.hostname) || /\.douyin\.com$/i.test(u.hostname) ? '/discover' : '/');
              await browseWithCookies(browser, home, { ...browseOpts, scrolls: 2, screenshot: false, timeoutMs: 60000 });
            } catch {}
          }
          const result = await browseWithCookies(browser, target, browseOpts);
          if (!result.ok) {
            log(`[browse] 失败 ${target.slice(0, 140)}：${result.error || '未知错误'}`);
            sendJson({ ok: false, error: result.error || '刷站失败' }, 502);
            return;
          }
          const shotDir = path.join(STATE_DIR, 'browse-shots');
          const shots = [];
          try {
            fs.mkdirSync(shotDir, { recursive: true });
            for (const b64 of result.shots || []) {
              const file = path.join(shotDir, 'browse-' + Date.now() + '-' + shots.length + '.jpg');
              fs.writeFileSync(file, Buffer.from(b64, 'base64'));
              shots.push(file);
            }
          } catch (error) { log(`[browse] 截图落盘失败：${error?.message ?? error}`); }
          let items = extractItems(result.apis || []);
          if (items.length < 3 && Array.isArray(result.cards) && result.cards.length) {
            items = items.concat(result.cards.map((c) => ({ site: '页面卡片', title: String(c.text || ''), href: String(c.href || '') })));
          }
          if (items.length < 3) items = items.concat(itemsFromText(result.text));
          const isSearchUrl = /\/search(\/|\?|$)/i.test(String(result.url || ''));
          // 搜索页里热搜榜会占满返回条目的前面几十行：把搜索结果提到最前、热榜压到 20 条，
          // 否则模型和群里的人看到的全是热搜话题，看不到真正搜出来的视频。
          if (isSearchUrl && items.length) {
            const isSearch = (x) => x.site === '抖音搜索';
            const isHot = (x) => x.site === '抖音热榜';
            items = items.filter(isSearch)
              .concat(items.filter((x) => !isSearch(x) && !isHot(x)), items.filter(isHot).slice(0, 20));
          }
          // 抖音刷到的视频顺手把无水印直链记进缓存：之后 qq_watch_video 看同一条几乎秒回，
          // 不用再为了一条视频重开一次浏览器。
          if (/douyin/i.test(String(result.url || '') + ' ' + target)) {
            try {
              const pairs = pairPlayUrls(result.apis || []);
              if (pairs.length) {
                douyinPlayCache.absorb(pairs);
                log(`[browse] 抖音直链缓存 +${pairs.length} 条（缓存共 ${douyinPlayCache.size()} 条）`);
              }
            } catch {}
          }
          // 结果缓存：抖音搜索接口按 IP/账号限流，刷几次就开始「静默拦截」（不弹滑块、直接给空）。
          // 命中缓存时优先给上次的真结果，别让群友干等一百秒看空气。
          const searchHits = items.filter((x) => x.site === '抖音搜索').length;
          const cacheDir = path.join(STATE_DIR, 'wb-cache');
          const cacheKey = crypto.createHash('sha1').update(String(target) + '|' + String(scrolls)).digest('hex').slice(0, 16);
          const cacheFile = path.join(cacheDir, cacheKey + '.json');
          let servedFromCache = false;
          let respNote = String(result.note || '');
          if (searchHits > 0) {
            // 真拿到了：更新缓存，并记「这个 profile 已经过审」，24 小时内不用再热身。
            try {
              fs.mkdirSync(cacheDir, { recursive: true });
              fs.writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), url: result.url, title: result.title, items: items.slice(0, 120), text: String(result.text || '').slice(0, 6000) }));
            } catch {}
            try { fs.writeFileSync(trustFile, JSON.stringify({ at: Date.now(), key: profileKey })); } catch {}
          } else if (isSearchUrl) {
            // 没拿到：看看缓存（30 分钟内）能不能顶上。
            try {
              const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
              const cItems = Array.isArray(c.items) ? c.items : [];
              if (cItems.some((x) => x.site === '抖音搜索') && Date.now() - Number(c.at || 0) < 30 * 60 * 1000) {
                items = cItems;
                servedFromCache = true;
                const mins = Math.round((Date.now() - Number(c.at || 0)) / 60000);
                respNote = `抖音这会儿在静默限流（没弹验证），这是 ${mins} 分钟前搜的同一批结果，稍等几分钟再刷就是新的`;
              }
            } catch {}
          }
          log(`[browse] ${String(result.title).slice(0, 60)}｜${(result.apis || []).length} 接口｜${items.length} 条｜${shots.length} 图｜${result.secs}s${servedFromCache ? '｜用缓存' : ''}`);
          sendJson({
            ok: true,
            url: result.url,
            title: result.title,
            secs: result.secs,
            injected: result.injected,
            textLen: result.textLen,
            note: respNote,
            cached: servedFromCache,
            captcha: result.captcha || null,
            apiCount: (result.apis || []).length,
            text: String((servedFromCache ? '' : result.text) || '').slice(0, 8000),
            items: items.slice(0, 120),
            shots
          });
          return;
        }
        // ── 外链视频看画面：yt-dlp 取流 → ffmpeg 抽帧拼图 → 图片回给模型 ──────
        if (req.method === 'POST' && url.pathname === '/api/media/video-frames') {
          const body = await readBody();
          const target = String(body?.url ?? '').trim();
          if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
          const md = cfg.socialV2?.media ?? {};
          const ffmpegPath = process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null;
          // 抖音单独走「浏览器接口挖 play_addr → 直链取流」：
          // yt-dlp 在本机对它自己的 cookie 文件回写必然 Permission denied，进程直接非 0 退出，
          // 上层只能看到「下载失败」，所以抖音这条路彻底不用 yt-dlp 了（详见 src/douyin.js 顶部）。
          let dl;
          if (isDouyinUrl(target)) {
            const ck = body?.cookiesFile || defaultCookiesFileFor(target);
            const profileKey = String(path.basename(String(ck || target || 'douyin'))).replace(/[^\w.-]+/g, '_').replace(/\.txt$/i, '') || 'douyin';
            // 抖动排查用：崩溃前最后一行日志能直接指向是哪一步死的（code=4294967295 没有 JS 堆栈）
            log(`[video] 抖音路径开工 target=${target.slice(0, 100)} ck=${ck ? path.basename(ck) : '(无)'} profile=wb-profile-${profileKey}`);
            try {
              dl = await downloadDouyinVideo(target, {
                browser: findBrowser(),
                cache: douyinPlayCache,
                cookiesFile: ck,
                profileDir: path.join(STATE_DIR, 'wb-profile-' + profileKey),
                maxBytes: Number(body?.maxBytes) || md.videoMaxBytes || undefined,
                browseTimeoutMs: Number(body?.browseTimeoutMs) || undefined,
                onStep: (m) => log('[video/dy] ' + m)
              });
            } catch (error) {
              log(`[video] 抖音取流抛异常：${error?.stack || error?.message || error}`);
              dl = { ok: false, error: '抖音取流异常：' + (error?.message || error) };
            }
            log(`[video] 抖音返回 ok=${dl?.ok} via=${dl?.via || '-'} bytes=${dl?.bytes || 0}${dl?.ok ? '' : ' err=' + String(dl?.error || '').slice(0, 160)}`);
            if (dl.ok) log(`[video] 抖音直链取流成功（via=${dl.via || '?'}）${dl.bytes || 0} 字节 ${target.slice(0, 100)}`);
          } else {
            dl = await downloadVideo(target, {
              ytdlpPath: md.ytdlpPath,
              ffmpegPath,
              maxBytes: Number(body?.maxBytes) || md.videoMaxBytes || undefined,
              maxHeight: body?.maxHeight,
              cookiesFromBrowser: body?.cookiesFromBrowser,
              cookiesFile: body?.cookiesFile || defaultCookiesFileFor(target)
            });
          }
          if (!dl.ok) {
            log(`[video] 下载失败 ${target.slice(0, 140)}：${dl.error || '未知错误'}`);
            sendJson({ ok: false, stage: 'download', error: dl.error || '下载失败', note: dl.note }, 502);
            return;
          }
          const gridOpts = {};
          const pick = (k, v) => { if (v !== undefined && v !== null && v !== '') gridOpts[k] = v; };
          pick('frames', body?.frames ?? md.videoFrames);
          pick('maxSeconds', body?.maxSeconds ?? md.videoMaxSeconds);
          pick('cols', md.videoCols);
          pick('rows', md.videoRows);
          pick('tileWidth', md.videoTileWidth);
          pick('maxBytes', md.videoMaxBytes);
          pick('ffmpegPath', ffmpegPath);
          const grid = await videoToFrameGrid(dl.buffer, gridOpts);
          if (!grid.ok) {
            log(`[video] 抽帧失败 ${target.slice(0, 140)}：${grid.error || '未知错误'}`);
            sendJson({ ok: false, stage: 'frames', error: grid.error || '抽帧失败' }, 502);
            return;
          }
          log(`[video] 抽帧成功 ${dl.bytes} 字节 → ${grid.note}`);
          sendJson({
            ok: true,
            url: target,
            title: dl.title || '',
            duration: grid.duration ?? null,
            frames: grid.frames ?? null,
            note: [grid.note, dl.note].filter(Boolean).join('；'),
            via: dl.via || '',
            image: { mimeType: grid.mimeType, data: grid.buffer.toString('base64') }
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/images/message') {
          const key = String(url.searchParams.get('key') ?? '').trim();
          const messageId = String(url.searchParams.get('messageId') ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
          if (currentMode === 'reserved2' && !agentToken) {
            sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
            return;
          }
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '一代 chat/reserved 模式图片已自动内联，按需图片工具仅 reserved2 模式可用' }, 403);
            return;
          }
          if (agentToken && !agentTokenOk(key, agentToken)) {
            sendJson({ ok: false, error: 'agent token 无效' }, 403);
            return;
          }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          if (agentToken && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
            return;
          }
          if (!agentToken && currentMode === 'closed-agent' && !v2ToolEnabled('getImages')) {
            sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
            return;
          }
          let media = findMessageMedia(key, messageId);
          if (!media.length) {
            // 本地缓冲里没有（引用的是很老的消息 / 桥接重启后已裁掉）→ 现去网关取一次
            media = await findMessageMediaLive(key, messageId);
          }
          if (!media.length) {
            sendJson({ ok: true, messageId, media: [], images: [], note: '这条消息在网关里也取不到图片（可能已撤回/过期，或本身只是文字/卡片）' });
            return;
          }
          try {
            const images = await fetchMediaData(media);
            sendJson({ ok: true, messageId, media, images });
          } catch (error) {
            log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 模型下载（MCP qq_download_model 走这里）─────────────────────────
        // 内部跑 E:/program/comfy-model-dl.sh → fastdl.sh：国内镜像优先、测速择优、慢就换源。
        // 完成后由桥接自己在群里回执（不用模型再发一条）。
        if (req.method === 'POST' && url.pathname === '/api/download/start') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const source = String(body.source ?? '').trim();
          const type = String(body.type ?? '').trim();
          const filename = String(body.filename ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          const MODEL_TYPES = new Set(['checkpoints', 'loras', 'vae', 'text_encoders', 'diffusion_models', 'unet', 'clip', 'clip_vision', 'upscale_models', 'controlnet', 'embeddings', 'style_models', 'model_patches']);
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!MODEL_TYPES.has(type)) { sendJson({ ok: false, error: `type 不支持：${type}（可用：${[...MODEL_TYPES].join('/')}）` }, 400); return; }
          if (!/^(hf:|gh:|https?:\/\/)/i.test(source)) { sendJson({ ok: false, error: 'source 必须是 hf:owner/repo/文件名、gh:owner/repo/... 或 http(s) 链接' }, 400); return; }
          if (!agentToken || !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const runningCount = downloadJobs.filter((j) => j.state === 'running').length;
          if (runningCount >= 2) { sendJson({ ok: false, error: `已有 ${runningCount} 个下载在跑，等一个结束再来` }, 429); return; }
          let name = (filename || source.split('/').pop() || 'download.bin').replace(/[^\w.\-()+@ ]+/g, '_').trim();
          if (!name || name === '.' || name === '..') { sendJson({ ok: false, error: '文件名不合法' }, 400); return; }
          const bashCandidates = [
            'C:/Users/TaiNiu/.dsh/profiles/desktop/node_modules/@dsh-ops/bash-win32-x64/bin/bash.exe',
            'C:/Program Files/Git/bin/bash.exe'
          ];
          const bash = bashCandidates.find((p) => fs.existsSync(p)) || 'bash';
          const job = { id: `dl-${Date.now()}`, key, type, source, filename: name, state: 'running', startedAt: Date.now(), tail: [] };
          downloadJobs.unshift(job);
          if (downloadJobs.length > 30) downloadJobs.pop();
          let child;
          try {
            child = spawn(bash, ['E:/program/comfy-model-dl.sh', type, source, name], { cwd: 'E:/program', windowsHide: true });
          } catch (error) {
            job.state = 'failed';
            sendJson({ ok: false, error: `起不来下载进程：${error?.message ?? error}` }, 500);
            return;
          }
          job.pid = child.pid;
          const keep = (d) => { job.tail.push(String(d)); if (job.tail.length > 40) job.tail.shift(); };
          child.stdout?.on('data', keep);
          child.stderr?.on('data', keep);
          child.on('close', async (code) => {
            job.state = code === 0 ? 'done' : 'failed';
            job.finishedAt = Date.now();
            // 🔴 2026-10-28 审计修复：这里原本把 models 根写死成 F:/Comfy-Desktop/...，
            // 而 LoRA 列表用的是 cfg.loraDir —— ComfyUI 一搬家，回执里的体积就永远是空。
            const modelsRoot = cfg.comfyModelsDir
              || (cfg.loraDir ? path.dirname(String(cfg.loraDir)) : 'F:/Comfy-Desktop/ComfyUI-Shared/models');
            const target = path.join(modelsRoot, type, name);
            let sizeText = '';
            try { sizeText = `${Math.round(fs.statSync(target).size / 1048576)}MB`; } catch { /* 没下下来 */ }
            const secs = Math.round((job.finishedAt - job.startedAt) / 1000);
            const msg = code === 0
              ? `✅ 下好了：${name}（${sizeText}，${secs}s），已放进 models/${type}`
              : `❌ 下载失败（${secs}s）：${name}。日志尾部：${job.tail.slice(-3).join(' ').slice(-240)}`;
            log(`[下载] ${job.id} ${code === 0 ? '成功' : '失败'} ${type}/${name} ${sizeText}`);
            try { await sendToQQ(key, msg); } catch (error) { log(`[下载] 回执发送失败: ${error?.message ?? error}`); }
          });
          sendJson({ ok: true, jobId: job.id, note: `开始下载 ${name} → models/${type}（慢会自动换源）` });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/download/status') {
          const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
          if (!agentToken || !isLiveAgentToken(agentToken)) { sendJson({ ok: false, error: '需要有效的会话令牌' }, 403); return; }
          sendJson({
            ok: true,
            jobs: downloadJobs.slice(0, 10).map((j) => ({ id: j.id, state: j.state, type: j.type, filename: j.filename, startedAt: j.startedAt, finishedAt: j.finishedAt || null }))
          });
          return;
        }

        // ── 识图端点（MCP qq_image_lookup 走这里）────────────────────────────
        // 给她"认图"的能力：给一张图，反查这是谁/哪部作品/原始出处，再拿 X 账号。
        // Yandex 反查 + Google Lens 并行，约 12 秒；同一时间只跑一个，避免开一堆浏览器。
        if (req.method === 'POST' && url.pathname === '/api/image/lookup') {
          const body = await readBody();
          let target = String(body?.url ?? '').trim();
          // 也可以只给 key + messageId：桥接自己去那条消息里捞图片直链（群里有人发图问"这是谁"就是这个用法）。
          if (!target && body?.messageId) {
            const key = String(body?.key ?? '').trim();
            let media = findMessageMedia(key, String(body.messageId));
            if (!media.length) media = await findMessageMediaLive(key, String(body.messageId));
            const pick = (Array.isArray(media) ? media : []).find((m) => m && m.url && /^https?:\/\//i.test(String(m.url)));
            if (pick) target = String(pick.url);
          }
          if (!/^https?:\/\//i.test(target)) { sendJson({ ok: false, error: '缺 url（传图片直链，或传 key + messageId 让我自己去取）' }, 400); return; }
          if (imageLookupBusy) { sendJson({ ok: false, error: '上一张还在认，等十几秒再试' }, 429); return; }
          imageLookupBusy = true;
          const startedAt = Date.now();
          try {
            const found = await lookupImage(target, { profileDir: path.join(STATE_DIR, '_lookup-profile') });
            log(`[识图] ${target.slice(0, 70)} → handles=${(found.handles || []).length} sites=${(found.sites || []).length} ${Date.now() - startedAt}ms`);
            sendJson(found);
          } catch (error) {
            log(`[识图] 失败 ${target.slice(0, 70)}：${error.message}`);
            sendJson({ ok: false, error: error.message }, 500);
          } finally {
            imageLookupBusy = false;
          }
          return;
        }

        // ── X 搜索端点（MCP qq_x_search 走这里）──────────────────────────────
        // 带 state/cookies/X.txt 的登录态渲染 x.com 搜索页，拿真 handle / 真推文 / 真原图。
        if (req.method === 'POST' && url.pathname === '/api/x/search') {
          const body = await readBody();
          const q = String(body?.q ?? '').trim();
          if (!q) { sendJson({ ok: false, error: '缺 q' }, 400); return; }
          if (xSearchBusy) { sendJson({ ok: false, error: '上一个搜索还在跑，等十几秒再试' }, 429); return; }
          xSearchBusy = true;
          const startedAt = Date.now();
          try {
            const found = await xSearch(q, { media: body?.media !== false, profileDir: path.join(STATE_DIR, '_xprofile') });
            log(`[X搜索] ${q} → posts=${(found.posts || []).length} ${Date.now() - startedAt}ms`);
            sendJson(found);
          } catch (error) {
            log(`[X搜索] 失败 ${q}：${error.message}`);
            sendJson({ ok: false, error: error.message }, 500);
          } finally {
            xSearchBusy = false;
          }
          return;
        }

        // ── LoRA 清单端点（MCP qq_list_loras 走这里）──────────────────────────
        // 让模型自己知道"现在装了哪些角色 LoRA、触发词是什么"，不用每次等人接线。
        // 直接读 safetensors 头里的训练元数据（ss_output_name / ss_tag_frequency）。
        // 同一角色可能有多条：用训练标签里的角色 tag 分组，附启发式评分 + 人工排名（state/lora-rank.json）。
        if (req.method === 'GET' && url.pathname === '/api/loras/list') {
          const loraDir = cfg.loraDir || 'F:/Comfy-Desktop/ComfyUI-Shared/models/loras';
          const GENERIC_TAGS = new Set(['1girl', 'solo', 'long hair', 'breasts', 'looking at viewer', 'smile', 'bangs', 'large breasts', 'blush', 'navel', 'nipples', 'nude', 'pussy', 'dress', 'hair ornament', 'jewelry', 'blue eyes', 'red eyes', 'purple eyes', 'brown hair', 'blonde hair', 'grey hair', 'pink hair', 'purple hair', 'white dress', 'masterpiece']);
          let manualRank = {};
          try {
            manualRank = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../state/lora-rank.json', import.meta.url)), 'utf8'));
          } catch { /* 没有人工排名就用启发式 */ }
          try {
            const files = fs.readdirSync(loraDir).filter((n) => /\.(safetensors|pt|ckpt|bin)$/i.test(n));
            let cnMap = {};
            try {
              cnMap = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'lora-cn.json'), 'utf8'));
            } catch { /* 没标注就留空 */ }
            const out = [];
            for (const file of files) {
              const full = path.join(loraDir, file);
              const st = fs.statSync(full);
              let outputName = '';
              let base = '';
              let topTags = [];
              let dim = 0;
              try {
                const fd = fs.openSync(full, 'r');
                const lenBuf = Buffer.alloc(8);
                fs.readSync(fd, lenBuf, 0, 8, 0);
                const len = Number(lenBuf.readBigUInt64LE(0));
                const head = Buffer.alloc(Math.min(len, 2 * 1024 * 1024));
                fs.readSync(fd, head, 0, head.length, 8);
                fs.closeSync(fd);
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
              // 角色分组键：优先"像角色 tag 的标签"（带括号或含作品名），否则退回训练输出名/文件名。
              // 光按第一个非通用标签会把 pointy ears / blue hair / japanese clothes 这类外观词当角色名。
              const looksLikeChar = (t) => /[（(]|waves|genshin|honkai|star\s?rail|impact|zenless|arknights|fate|blue\s?archive|nikke/i.test(String(t)) && !GENERIC_TAGS.has(String(t).toLowerCase());
              const charTag = topTags.find(looksLikeChar) || '';
              // 输出名里的中文（很多国内作者会写成"KC-ill-鸣潮-绯雪"）比英文缩写更像角色名
              const cjk = (String(outputName).match(/[\u4e00-\u9fa5]{2,}/g) || []).join('');
              const group = String(charTag || cjk || outputName || file.replace(/\.\w+$/, ''))
                .toLowerCase()
                .replace(/\s*-\s*(ill|tanger|illustrious).*$/i, '')
                .replace(/\b(ilv?[\d.]+|xl|lora|v\d+)\b/gi, ' ')
                .replace(/[_-]+/g, ' ')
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
              const manual = manualRank[file] || null;
              out.push({
                file,
                cn: cnMap[file] || '',
                outputName,
                base,
                dim,
                topTags,
                group,
                heuristic: score,
                heuristicWhy: reasons.join('、'),
                rank: manual?.score ?? null,
                preferred: manual?.preferred === true,
                mb: Math.round(st.size / 1048576),
                usage: `generate_image(provider="comfyui", workflow="角色-自装LoRA(Illustrious)", prompt="lora:${file}:0.8, ...")`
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
            sendJson({ ok: true, dir: loraDir, count: out.length, duplicates, loras: out });
          } catch (error) {
            sendJson({ ok: false, error: `读取 LoRA 目录失败：${error?.message || error}` }, 500);
          }
          return;
        }

        // ── 保存消息内图片到本地（MCP qq_save_message_image 走这里）─────────
        // 为什么要这一步：模型只能在上下文里"看见"QQ 图片，拿不到磁盘路径；而图生图
        // （edit_image 的 source_path）要的是本地文件。所以把那条消息里的图落盘，回一个绝对路径。
        if (req.method === 'POST' && url.pathname === '/api/images/save-message') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const messageId = String(body.messageId ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
          if (currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式必须携带 agent token' }, 403); return; }
          if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
            return;
          }
          try {
            let media = findMessageMedia(key, messageId);
            if (!Array.isArray(media) || media.length === 0) media = await findMessageMediaLive(key, messageId);
            if (!Array.isArray(media) || media.length === 0) { sendJson({ ok: false, error: '这条消息里没有图片/表情（网关也取不到，可能已撤回/过期）' }, 404); return; }
            // 优先拿原始图：fetchMediaData 给的是「给模型看」的归一化结果（动图会变成抽帧拼图），
            // 拿去当图生图参考会把整张网格画进去。所以先试 fetchOneBotImage 的原图，失败再退回归一化数据。
            let buffer = null;
            let mimeType = '';
            const still = media.find((m) => m && m.kind !== 'video' && m.kind !== 'face');
            if (still) {
              try {
                const raw = await fetchOneBotImage(still);
                if (raw?.buffer?.length) { buffer = raw.buffer; mimeType = String(raw.mimeType || ''); }
              } catch (error) {
                log(`[参考图] 原图获取失败，退回归一化数据: ${error?.message ?? error}`);
              }
            }
            if (!buffer) {
              const pics = await fetchMediaData(media);
              const hit = pics.find((m) => m && m.data && m.kind !== 'video');
              if (hit?.data) { buffer = Buffer.from(String(hit.data), 'base64'); mimeType = String(hit.mimeType || ''); }
            }
            if (!buffer?.length) { sendJson({ ok: false, error: '图片取不到（可能已过期或只有表情包）' }, 404); return; }
            const ext = /jpe?g/i.test(mimeType) ? 'jpg' : (/webp/i.test(mimeType) ? 'webp' : (/gif/i.test(mimeType) ? 'gif' : 'png'));
            const dir = path.join(os.tmpdir(), 'qq-ref-images');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `ref-${Date.now()}.${ext}`);
            fs.writeFileSync(file, buffer);
            log(`[参考图] 已保存 ${key}#${messageId} → ${file}（${Math.round(buffer.length / 1024)}KB）`);
            sendJson({ ok: true, path: file, mimeType: mimeType || 'image/png', bytes: buffer.length });
          } catch (error) {
            log(`[参考图] 保存失败 ${key}#${messageId}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `保存参考图失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 发送本地图片端点（MCP qq_send_local_image 走这里）───────────────
        // 出图只留一条实现：DSH 的 image-gen 插件（provider 在插件里选本地 ComfyUI 或云端 API）。
        // 桥接这边不再自己拼工作流出图，只负责把插件生成好的文件发到 QQ 会话。
        if (req.method === 'POST' && url.pathname === '/api/images/send-file') {
          const body = await readBody();
          const key = String(body.key ?? '').trim();
          const filePath = String(body.path ?? body.file ?? '').trim();
          const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
          // 【会话内对话·硬拦截】主人在 DSH 会话里手打的那一轮，图也不许往群里丢。
          const v2InterjectImg = v2SessionInterjectionError(key);
          if (v2InterjectImg) { sendJson({ ok: false, error: v2InterjectImg }, 403); return; }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
          if (!filePath) { sendJson({ ok: false, error: 'path 不能为空（给生成好的图片绝对路径）' }, 400); return; }
          if (currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式发图必须携带 agent token' }, 403); return; }
          if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '当前模式不允许向该会话发图' }, 403);
            return;
          }
          // 【网图直链】她找鸡/发网图时手上只有 https 链接，没有本地文件。
          // 桥接自己下载（15 秒 × 2 种 referer、上限 12MB、只认真实图片头），再走同一条发送路径。
          if (/^https?:\/\//i.test(filePath)) {
            try {
              const IMG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
              // 防盗链方向是反的：pbs.twimg.com 认 x.com 的 referer，带 cn.bing.com 直接回 351 拒绝（实测 425 字节错误页）；
              // 国内图床反过来常要搜索引擎 referer。所以按域名先选一个，不行再换另一个。
              let host = '';
              try { host = new URL(filePath).hostname; } catch { /* 畸形 URL 交给 fetch 报错 */ }
              const refA = /(^|\.)twimg\.com$/i.test(host) ? 'https://x.com/' : 'https://cn.bing.com/';
              const refB = refA === 'https://x.com/' ? 'https://cn.bing.com/' : 'https://x.com/';
              let buf = null;
              let lastErr = null;
              for (const ref of [refA, refB]) {
                try {
                  const res = await fetch(filePath, {
                    headers: { 'user-agent': IMG_UA, referer: ref, accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8' },
                    signal: AbortSignal.timeout(15000)
                  });
                  if (!res.ok) throw new Error(`HTTP ${res.status}`);
                  const b = Buffer.from(await res.arrayBuffer());
                  if (b.length < 1024) throw new Error(`内容太小 ${b.length}B`);
                  buf = b;
                  break;
                } catch (error) { lastErr = error; }
              }
              if (!buf) throw new Error(`下载失败（${refA} 与 ${refB} 都试了）：${lastErr?.message ?? lastErr}`);
              if (buf.length > 12 * 1024 * 1024) throw new Error(`图片过大（${(buf.length / 1048576).toFixed(1)}MB，上限 12MB）`);
              if (buf.length < 1024) throw new Error('下载到的内容太小，不像图片');
              // 只认真实图片头：防盗链/错误页返回的 HTML 一律拒绝，否则群里会出现一张破图。
              const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
              const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
              const isWebp = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
              const isGif = buf.toString('ascii', 0, 3) === 'GIF';
              if (!isPng && !isJpg && !isWebp && !isGif) throw new Error('这个链接不是图片（可能是网页或防盗链）');
              await sendImageToQQ(key, buf);
              log(`[发图] 已发送网图 ${filePath.slice(0, 90)} 到 ${key}（${Math.round(buf.length / 1024)}KB）`);
              sendJson({ ok: true, note: `已发送网图到 QQ（${Math.round(buf.length / 1024)}KB）` });
            } catch (error) {
              log(`[发图] 网图失败 ${key}: ${error?.message ?? error}｜${filePath.slice(0, 110)}`);
              sendJson({ ok: false, error: `发网图失败：${error?.message ?? error}` }, 500);
            }
            return;
          }
          try {
            const abs = path.resolve(filePath);
            const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
            const mimeType = MIME[path.extname(abs).toLowerCase()];
            if (!mimeType) throw new Error(`不是支持的图片格式：${path.extname(abs) || '（无扩展名）'}`);
            const st = fs.statSync(abs);
            if (!st.isFile()) throw new Error('路径不是文件');
            const MAX_SEND_BYTES = 12 * 1024 * 1024;
            if (st.size > MAX_SEND_BYTES) throw new Error(`图片过大（${(st.size / 1048576).toFixed(1)}MB，上限 12MB）`);
            const buffer = fs.readFileSync(abs);
            await sendImageToQQ(key, buffer);
            log(`[发图] 已发送 ${abs} 到 ${key}（${Math.round(buffer.length / 1024)}KB）`);
            sendJson({ ok: true, note: `已发送到 QQ（${Math.round(buffer.length / 1024)}KB）` });
          } catch (error) {
            log(`[发图] 失败 ${key}: ${error?.message ?? error}`);
            sendJson({ ok: false, error: `发图失败：${error?.message ?? error}` }, 500);
          }
          return;
        }

        // ── 统一发送端点（MCP 旧发送工具也走这里） ───────────────────────────
        if (req.method === 'POST' && (url.pathname === '/api/send/group' || url.pathname === '/api/send/private' || url.pathname === '/api/send/reply')) {
          const body = await readBody();
          const token = String(body.token ?? '').trim();
          const isPrivate = url.pathname === '/api/send/private';
          const isReply = url.pathname === '/api/send/reply';
          const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
          const message = unquoteJsonString(String(body.message ?? '').trim());
          // 引用 id 与端点无关：/api/send/reply 与另两个端点都允许带（是否真的引用由下游按 id 判断）。
          // 旧写法 `isReply ? body.replyToMessageId : body.replyToMessageId` 两个分支一模一样，
          // 保留 isReply 变量只是为了下面的端点语义判断，别再让人以为这里有过分支逻辑。
          const replyToMessageId = body.replyToMessageId;
          const atUserId = body.atUserId ?? null;
          const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
          // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（不是桥接投递的），不许往群里倒。
          const v2Interject = v2SessionInterjectionError(key);
          if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
          // 安全边界：发送工具只允许在 closed-agent（管理员私聊）或 reserved2（二代 AI 带会话令牌）下使用；
          // chat/reserved 的自动转发已覆盖正常回复，MCP 发送工具不应成为 prompt injection 的越权出口。
          if (currentMode === 'chat' || currentMode === 'reserved') {
            sendJson({ ok: false, error: '发送工具仅限 closed-agent / reserved2 模式使用' }, 403);
            return;
          }
          if (socialV2.paused && token) {
            sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
            return;
          }
          if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return; }
          if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
          if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
            sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
            return;
          }
          if (currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
          // 2026-10-29 修复：令牌是会话绑定的，她在自习/群里时手里那枚令牌属于那个群会话，
          // 拿它发私聊必然 403 —— 实测 qq_send_private_message 17/18 失败，全是自习槽想向主人汇报。
          // 放宽一条窄路：目标是主人的私聊(cfg.ownerQQ) 且令牌是任一活跃会话的智能体令牌就放行；
          // 别人的私聊、别的群仍走原来的会话绑定校验，槽隔离不受影响。
          if (token && !agentTokenOk(key, token)) {
            const ownerDm = isPrivate && String(targetId) === String(cfg.ownerQQ ?? '');
            if (!(ownerDm && isLiveAgentToken(token))) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
          }
          const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
          if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
          if (shouldBlockSilentReply(key)) {
            sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
            return;
          }
          const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
          if (!keyMatch) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
          const kind = keyMatch[1];
          const id = Number(keyMatch[2]);
          if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
            sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
            return;
          }
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
            sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
            return;
          }
          let quotedInfo = null;
          let actualReplyToMessageId = replyToMessageId;
          if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
            const stForReply = getSocialV2State(key);
            const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
            if (!resolved) {
              sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
              return;
            }
            quotedInfo = resolved.info;
            actualReplyToMessageId = resolved.messageId;
          }
          const sendCfg = cfg.socialV2?.send ?? {};
          const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
          if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return; }
          if (SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
          // st/now 必须声明在 try **之外**：下面的 catch 要用它们回滚预占的发送额度。
          // 写在 try 里时 catch 拿到的是块作用域外的名字 ⇒ ReferenceError（send-burst
          // 曾整段踩过同型问题，见体检报告 #1 / R2）。后果不是"少一行日志"，而是
          // 失败响应变成「st is not defined」、额度不回滚（接下来一分钟全是假 429），
          // 且部分成功的已发消息不会被记进 recentMessages。
          const st = getSocialV2State(key);
          const now = Date.now();
          try {
            const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
            const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
            const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
            const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
            if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
              sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
              return;
            }
            st.sendTimes.push(now);
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            const sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
            recordSentMessagesV2(key, sentMessages);
            st.lastAiReplyAt = now;
            st.lastActionAt = now;
            st.wakeConfig.noActionCount = 0;
            saveSocialV2State();
            log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 条`);
            appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 条：${message.slice(0, 80)}`);
            if (sentMessages.length > 0) scheduleReplyCheckV2(key);
            sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo });
          } catch (error) {
            if (error?.sent?.length) {
              recordSentMessagesV2(key, error.sent);
              log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
            }
            // 失败/未发出的消息回滚预占的发送额度，避免假 429。
            const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
            const failedCount = Math.max(0, 1 - sentCount);
            for (let i = 0; i < failedCount; i++) {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
            }
            if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
            saveSocialV2State();
            sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
          }
          return;
        }
        // ── 清除上下文 / 清空工作区 ──────────────────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/session/reset') {
          const body = await readBody();
          const key = String(body.key ?? '');
          if (!key || !anySessionIdFor(key)) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
          sessionEpoch++;
          const oldSessionId = state.sessions[key] ?? anySessionIdFor(key);
          delete state.sessions[key];
          retireSessionOne(slotKeyForScope(key, 'guest'));
          modelAppliedSessions.delete(oldSessionId);
          // 权限元数据必须与映射一起删除，否则会永久残留在 sessions.json 里。
          delete state.sessionPolicies[key];
          reverse.delete(oldSessionId);
          forgetDeliveryCursor(oldSessionId);
          collectors.delete(oldSessionId);
          sendToolSucceededSessions.delete(oldSessionId);
          pendingSendToolCalls.delete(oldSessionId);
          v2TurnStartAt.delete(oldSessionId);
          turnLeaseNoted.delete(oldSessionId);
          toolCallNames.delete(oldSessionId);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '会话已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          social.silentTurns.delete(oldSessionId);
          social.exitingSessions.delete(oldSessionId);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 归档只隐藏会话，不终止 DSH 侧排队的工作；先清队列并取消当前回合。
          try { await withTimeout(api.stopSessionWork(oldSessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: oldSessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
          sendJson({ ok: true, key, archived: oldSessionId });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/workspace/reset') {
          sessionEpoch++;
          let archivedCount = 0;
          let stoppedCount = 0;
          try {
            // 新版 DSH 不再提供 workspace.list；改为扫描本桥接创建的会话目录并归档。
            // 只处理 cwd 位于 qq-bridge state/ 下的根会话；子代理会话由父会话管理，不能误归档。
            const list = unwrap(await withTimeout(api.sessions.list({}), DSH_CONTROL_TIMEOUT_MS, 'sessions.list'), 'session.list');
            const stateDir = path.resolve(STATE_DIR);
            const statePrefix = path.normalize(stateDir + path.sep);
            const normPath = (p) => path.normalize(String(p ?? '').replace(/\//g, path.sep));
            const isUnderState = (cwd) => process.platform === 'win32'
              ? cwd.toLowerCase().startsWith(statePrefix.toLowerCase())
              : cwd.startsWith(statePrefix);
            for (const item of list.items ?? []) {
              if (item.origin === 'subagent' || item.parentSessionId) continue;
              const cwd = normPath(item.cwd);
              if (isUnderState(cwd)) {
                // 归档只隐藏会话；必须先把 DSH 侧排队的工作清掉并取消当前回合。
                try { await withTimeout(api.stopSessionWork(item.sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); stoppedCount += 1; }
                catch (error) { log(`⚠️ 停止旧会话失败 ${item.sessionId}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
                try { await withTimeout(api.workspace.archiveSession({ sessionId: item.sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); archivedCount += 1; } catch {}
              }
            }
          } catch {}
          for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            cancelPendingEntry(entry).catch(() => {});
          }
          pending.clear();
          queued.clear();
          queuedHintAt.clear();
          sessionPromises.clear();
          drainAllPromptQueues('工作区已清空');
          social.states.clear();
          social.recentMessages.clear();
          messageMediaStore.clear();
          seenForwardIds.clear();
          social.pendingSummaries.clear();
          social.silentContext.clear();
          social.silentTurns.clear();
          social.exitingSessions.clear();
          slangWindows.clear();
          slangExtractionCooldowns.clear();
          slangSubmitTimes.clear();
          cancelAllSocialTimers();
          clearAllSocialV2Timers();
          // 清空工作区 = 所有会话连同 token 一起作废，两张表整体清掉（比逐会话摘除更不容易漏）。
          socialV2.conversations.clear();
          CONVERSATION_TOKENS.clear();
          KNOWN_AGENT_TOKENS.clear();
          saveSocialV2State();
          state.sessions = {};
          state.sessionPolicies = {};
          reverse.clear();
          collectors.clear();
          sendToolSucceededSessions.clear();
          pendingSendToolCalls.clear();
          v2TurnStartAt.clear();
          toolCallNames.clear();
          saveState();
          try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
          log(`控制台：已清空 QQ 聊天工作区（停止 ${stoppedCount} 个、归档 ${archivedCount} 个会话，映射与活动日志已清空）`);
          sendJson({ ok: true, archivedCount, stoppedCount });
          return;
        }
        // ── 重启桥接（守护模式下 5 秒后自动拉起） ──────────────────────────────
        if (req.method === 'POST' && url.pathname === '/api/restart') {
          sendJson({ ok: true, message: '正在重启桥接（若由守护窗口启动，5 秒后自动恢复）…' });
          setTimeout(() => {
            log('控制台：重启桥接');
            // 退出前落盘：SIGINT/SIGTERM 的收尾路径会 saveState()/saveSocialV2State()，
            // 而重启这条路径以前直接 process.exit，500ms 窗口内改动的唤醒配置/计数器会丢。
            try { saveState(); } catch (error) { log('重启前保存会话映射失败:', error?.message ?? error); }
            try { saveSocialV2State(); } catch (error) { log('重启前保存二代会话状态失败:', error?.message ?? error); }
            releaseLock();
            process.exit(0);
          }, 500);
          return;
        }
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        // 允许抛错方附带机器可读字段（例如 throughSeq 越界时直接给出当前安全水位），
        // 省掉模型"报错 → 再读一次 unread → 再试"的整轮往返。只在确实带了 details 时合并。
        const details = error?.details && typeof error.details === 'object' ? error.details : null;
        sendJson({ ok: false, error: error?.message ?? String(error), ...(details ?? {}) }, status);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      log(`本地控制台已启动：http://127.0.0.1:${port}`);
      // 刷站用的持久 profile 里 90% 是 Chrome 缓存（实测一个能到 400MB+，state 被撑到 1.9G）。
      // 每次启动顺手清掉缓存目录：cookie/localStorage 在 Default 下别的位置，不受影响。
      (async () => {
        try {
          const names = await fs.promises.readdir(STATE_DIR);
          for (const name of names) {
            if (!/^wb-profile-/.test(name)) continue;
            const root = path.join(STATE_DIR, name);
            for (const sub of ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/DawnGraphiteCache', 'Default/DawnWebGPUCache', 'Default/ShaderCache', 'Default/GrShaderCache', 'ShaderCache', 'GrShaderCache']) {
              try { await fs.promises.rm(path.join(root, sub), { recursive: true, force: true, maxRetries: 2 }); } catch {}
            }
          }
        } catch {}
      })().catch(() => {});
    });
    // 端口被占用说明已有实例在跑：以 exit 2 退出，守护脚本会识别为"已有实例"而不是无限重启
    server.on('error', (error) => {
      log(`控制台服务错误: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }

  // QQ 发送队列（顺序发送 + 间隔，避免触发频率限制）
  //
  // ── 为什么按会话分链（而不是全局一条链）─────────────────────────────────────
  //
  // 原来这里是模块级唯一一条 `let sendChain = Promise.resolve()`，所有会话共用。
  // 于是 A 群连发 6 条（条间还有 sendDelayMs 的随机间隔）时，B 群的一条消息要排在
  // 它后面等着 —— 实测 B 群被阻塞约 7.3 秒。三个后果：
  //
  //   ① 跨会话串行：活跃群的刷屏会把其它群/私聊的回复一起拖慢；
  //   ② 时序侧信道：观察"我的消息多久被回"可以推断另一个会话正在刷屏（而攻击者
  //      本来不该知道别的会话的存在）；
  //   ③ 与"按会话隔离"的整体设计不一致 —— 会话状态、令牌、水位都是 per-key 的，
  //      唯独发送队列是全局的。
  //
  // 需要保序的只有**同一个会话内部**：`sendToQQ` 的"先文字后表情"、`sendBurst` 的
  // 条间间隔，都是同一 key 内的顺序要求。跨 key 没有任何顺序语义，不需要串。
  const sendChains = new Map();
  const sendChainKey = (key) => String(key);
  const sendChainFor = (key) => sendChains.get(sendChainKey(key)) ?? Promise.resolve();
  /** 记回该会话的链尾；链跑完后若没有新的追加就把条目删掉（避免 Map 无界增长）。 */
  function rememberSendChain(key, chain) {
    const canonical = sendChainKey(key);
    sendChains.set(canonical, chain);
    const cleanup = () => { if (sendChains.get(canonical) === chain) sendChains.delete(canonical); };
    chain.then(cleanup, cleanup);
    return chain;
  }

  // ── 出站消息 id 台账（撤回用）──────────────────────────────────────────────────
  // 为什么要单独记一份：二代会话的 recentMessages 是「给模型看的上下文」，历史上文本发送
  // 只记了文字、没记 message_id（见 recordSentMessagesV2），于是模型调撤回时根本拿不到
  // 可撤回的 id。这里按会话维护一个很小的环形表（每会话 40 条），所有出站路径
  // （文本 / 图片 / 表情 / 语音）都记账，撤回时优先用它，够不到再退回 recentMessages。
  const sentMessageIdLog = new Map();
  const SENT_ID_KEEP_PER_KEY = 40;
  function recordOutboundMessageId(key, messageId, info = {}) {
    if (messageId === null || messageId === undefined) return;
    const id = String(messageId).trim();
    if (!/^-?[0-9]+$/.test(id)) return;
    const canonical = canonicalV2Key(key) ?? key;
    let list = sentMessageIdLog.get(canonical);
    if (!list) { list = []; sentMessageIdLog.set(canonical, list); }
    list.push({
      messageId: id,
      at: Date.now(),
      kind: String(info.kind ?? 'text'),
      preview: truncateText(String(info.preview ?? ''), 60)
    });
    if (list.length > SENT_ID_KEEP_PER_KEY) list.splice(0, list.length - SENT_ID_KEEP_PER_KEY);
  }
  /** 最近出站的 id（新的在前）。limit 默认 10。 */
  function recentOutboundMessageIds(key, limit = 10) {
    const canonical = canonicalV2Key(key) ?? key;
    const list = sentMessageIdLog.get(canonical) ?? [];
    return list.slice(-Math.max(1, limit)).reverse();
  }
  /**
   * 真正调用 OneBot 撤回（delete_msg）。不抛异常，回 {ok, messageId, error}，
   * 方便一次撤多条时逐条给回执（QQ 侧会因为「超过 2 分钟」或「无权限」分别失败）。
   */
  async function recallOneBotMessage(messageId) {
    const id = String(messageId ?? '').trim();
    if (!/^-?[0-9]+$/.test(id)) return { ok: false, messageId: id, error: 'messageId 必须是非零整数（消息 id 可能为负数）' };
    const numeric = Number(id);
    const payloadId = Number.isSafeInteger(numeric) ? numeric : id;
    try {
      await bot.deleteMessage(payloadId);
      return { ok: true, messageId: id };
    } catch (error) {
      return { ok: false, messageId: id, error: error?.message ?? String(error) };
    }
  }
  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    // 整串没命中时再看片段：拆成两条发出去的令牌，单条只有片段，
    // 这里必须把片段也抹掉，否则两条拼起来仍是完整令牌。
    return hasKnownTokenFragment(s) ? '***' : s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  // ── QQ 风控护栏（2026-10-30）：发送节流 + 风控自动退避 ───────────────────
  // 为什么放在 fetch 层：语音/图片走 OneBot HTTP（send_private_msg / send_group_msg），
  // 文本走 WebSocket（已有 sendDelayMs / burst 间隔）。这里只管 HTTP 那条腿，
  // 一个钩子覆盖全部 HTTP 发送调用点，不用改 8 处 fetch。
  // 语音是 QQ 风控最敏感的类型之一：连着甩语音条比连发文字更容易被限。
  let qqLastVoiceAt = 0;
  let qqLastAnySendAt = 0;
  let qqRiskCooldownUntil = 0;
  const QQ_RISK_RE = /风控|频繁|上限|too many|rate ?limit|limit reached|发送失败|敏感|违规/i;

  function qqPaceCfg() {
    const p = cfg.socialV2?.qqPacing ?? {};
    return {
      enabled: p.enabled !== false,
      voiceGapMinMs: Number(p.voiceGapMinMs) > 0 ? Number(p.voiceGapMinMs) : 6000,
      voiceGapMaxMs: Number(p.voiceGapMaxMs) > 0 ? Number(p.voiceGapMaxMs) : 14000,
      sendGapMinMs: Number(p.sendGapMinMs) > 0 ? Number(p.sendGapMinMs) : 1200,
      sendGapMaxMs: Number(p.sendGapMaxMs) > 0 ? Number(p.sendGapMaxMs) : 3200,
      riskCooldownMs: Number(p.riskCooldownMs) > 0 ? Number(p.riskCooldownMs) : 300000
    };
  }

  async function qqHttpPaceGate(bodyText) {
    const pc = qqPaceCfg();
    if (!pc.enabled) return;
    if (Date.now() < qqRiskCooldownUntil) {
      const waitMs = qqRiskCooldownUntil - Date.now();
      log(`[风控] 冷却中，本条发送等 ${Math.round(waitMs / 1000)}s`);
      await sleep(waitMs);
    }
    const body = String(bodyText ?? '');
    const isVoice = body.includes('"record"');
    const gapMin = isVoice ? pc.voiceGapMinMs : pc.sendGapMinMs;
    const gapMax = Math.max(gapMin, isVoice ? pc.voiceGapMaxMs : pc.sendGapMaxMs);
    const lastAt = isVoice ? qqLastVoiceAt : qqLastAnySendAt;
    if (!lastAt) {
      // 第一条没有参照点，但必须在这里记时间戳，否则下一条永远拿不到 lastAt（护栏形同虚设）
      const now = Date.now();
      if (isVoice) qqLastVoiceAt = now;
      qqLastAnySendAt = now;
      return;
    }
    const gap = randInt(gapMin, gapMax);
    const elapsed = Date.now() - lastAt;
    if (elapsed < gap) {
      const waitMs = gap - elapsed;
      if (waitMs > 800) log(`[风控] 节流：${isVoice ? '语音' : '图片'}等 ${(waitMs / 1000).toFixed(1)}s（间隔下限 ${(gap / 1000).toFixed(1)}s）`);
      await sleep(waitMs);
    }
    const now = Date.now();
    if (isVoice) qqLastVoiceAt = now;
    qqLastAnySendAt = now;
  }

  function qqNoteRiskReply(textOut) {
    const msg = String(textOut ?? '');
    if (!QQ_RISK_RE.test(msg)) return false;
    const pc = qqPaceCfg();
    qqRiskCooldownUntil = Date.now() + pc.riskCooldownMs;
    log(`[风控] 网关疑似风控：${msg.slice(0, 120)} → 暂停发送 ${Math.round(pc.riskCooldownMs / 60000)} 分钟`);
    return true;
  }

  if (typeof globalThis.fetch === 'function' && globalThis.__qqSendGuarded !== true) {
    globalThis.__qqSendGuarded = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async function qqGuardedFetch(input, init) {
      const url = typeof input === 'string' ? input : String(input?.url ?? '');
      const isQqSend = /\/send_(?:group|private)_msg(?:\?|$)/.test(url);
      if (isQqSend) {
        try {
          await qqHttpPaceGate(init?.body);
        } catch (error) {
          log('[风控] 节流异常，直接放行：', error?.message ?? error);
        }
      }
      const res = await originalFetch(input, init);
      if (isQqSend) {
        try {
          const clone = res.clone();
          const data = await clone.json();
          const rc = Number(data?.retcode);
          if (Number.isFinite(rc) && rc !== 0) qqNoteRiskReply(data?.message ?? data?.wording ?? `retcode ${rc}`);
        } catch {
          // 非 JSON 响应（网关异常页）不当风控处理，交给调用方的原有错误分支
        }
      }
      return res;
    };
  }

  // ── 复读护栏（2026-10-30）：近似重复就轻改 ───────────────────────────────
  // 为什么需要：QQ 判重主要抓「几乎一样的字符串反复发」，同一句话连发几次比
  // 频率更容易触发。这里在发送前拿近期发过的正文做相似度比较，撞车就换标点/加个语气词。
  const recentSentTexts = new Map(); // key -> [归一化正文, ...]（最多 12 条）
  function normalizeForDedupe(s) {
    return String(s ?? '')
      .replace(/[\s\u3000]/g, '')
      .replace(/[，。！？、～~…—\-·,.!?;:；："'“”‘’（）()【】\[\]]/g, '')
      .toLowerCase();
  }
  function levenshteinRatio(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (Math.abs(a.length - b.length) > Math.max(12, b.length * 0.5)) return 0;
    if (a.length * b.length > 40000) return 0.5; // 太长不比精细距离，免得拖住发送链
    const lb = b.length;
    let prev = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= lb; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      prev = cur;
    }
    return 1 - prev[lb] / Math.max(a.length, lb);
  }
  function varyIfRepeated(key, part, { commit = true } = {}) {
    const norm = normalizeForDedupe(part);
    if (norm.length < 4) return part;
    const hist = recentSentTexts.get(key) ?? [];
    const dup = hist.some((old) => levenshteinRatio(norm, old) >= 0.88);
    if (commit) rememberSentText(key, norm);
    if (!dup) return part;
    let out = String(part).replace(/[。！？～…，、\s]+$/, '');
    const tails = ['～', '。', '…', '！', '，'];
    out += tails[Math.floor(Math.random() * tails.length)];
    if (Math.random() < 0.5 && !/^(欸|嗯|啊|唔|呃)[，,]/.test(out)) {
      const heads = ['欸，', '嗯，', '啊，', '唔，', '呃，'];
      out = heads[Math.floor(Math.random() * heads.length)] + out;
    }
    log(`[去重] 近似重复已换说法：${String(part).slice(0, 24)}… → ${out.slice(0, 24)}…`);
    return out;
  }

  /**
   * 记一条「真的发出去了」的正文（复读护栏的比对历史）。
   *
   * 只在发送成功后记账：发失败的那条用户根本没看见，把它算进历史会让**重试**
   * 被误判成复读、把同一句话改写成另一句（delivery 重试测试就是这样暴露的）。
   */
  function rememberSentText(key, partOrNorm) {
    const norm = normalizeForDedupe(partOrNorm);
    if (norm.length < 4) return;
    const hist = recentSentTexts.get(key) ?? [];
    recentSentTexts.set(key, [norm, ...hist].slice(0, 12));
  }

  function sendToQQ(key, msg, { ai = false } = {}) {
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai });
    // 表情包标记先剥掉再分条：标记本身不能进 QQ 气泡，正文发完再补一张表情。
    const stickerSplit = parseStickerMarkers(redactKnownTokensOnly(msg));
    const safeMsg = stickerSplit.text;
    const [kind, id] = key.split(':');
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    for (const part of parts) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          const outText = varyIfRepeated(key, part, { commit: false });
          if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(outText))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(outText))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          rememberSentText(key, part);
        })
        .catch((error) => {
          lastSendFailed.set(key, true);
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
        })
        .then(() => sleep(cfg.sendDelayMs));
    }
    if (stickerSplit.refs.length > 0) {
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          await sendStickerRefs(kind, id, stickerSplit.refs.slice(0, 1), {});
        })
        .catch((error) => log(`[表情包] 发送失败 (${key}):`, error?.message ?? error));
    }
    return rememberSendChain(key, sendChain);
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 真人式分条发送 ──────────────────────────────────────────────────────
  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超长段落：先按次要标点拆，再按字符硬拆，保证不丢内容、不退回单条长消息。
  // URL 会被当作不可拆分的原子，避免把 https://... 这种整条网页地址拆断。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    // ⚠️ 占位符 \u0000URL<n>\u0000 必须是**不可切开的最小单位**。
    // 早先的实现对超长 token 直接按 safeMax 硬切，会把占位符拦腰截断
    // （如 "\u0000UR" + "L0\u0000"），后面的还原正则 \u0000URL(\d+)\u0000 就匹配不上 →
    // **URL 整条丢失 + 裸 NUL + 字面量 "URL0" 被发进 QQ 消息**（实测 13 个偏移里 5 个损坏）。
    // 这里改成按占位符边界切分，宁可某段略超 max 也绝不切碎占位符。
    const PLACEHOLDER_ANY = /\u0000URL\d+\u0000/;
    const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
    /** 把 token 切成 {text, isPlaceholder} 序列（占位符整体一块，绝不拆） */
    const splitByPlaceholder = (tok) => {
      const parts = [];
      let last = 0;
      let m;
      PLACEHOLDER_ALL.lastIndex = 0;
      while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
        if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
        parts.push({ text: m[0], isPlaceholder: true });
        last = m.index + m[0].length;
      }
      if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
      return parts;
    };
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (const piece of splitByPlaceholder(tok)) {
          // 占位符整块输出；普通文本仍按 safeMax 切
          if (piece.isPlaceholder) { out.push(piece.text); continue; }
          for (let i = 0; i < piece.text.length;) {
            let end = Math.min(i + safeMax, piece.text.length);
            // 绝不在代理对（emoji、部分生僻字）中间下刀：硬切会产生「半个 emoji」，
            // 两个孤立代理各自成为一条 QQ 消息、永远无法再拼回，群友看到的就是乱码方块。
            // 退一格把整个字符让给下一段；若退成空串就不退（safeMax 极小时），
            // 宁可硬切也要保证循环一定前进。逻辑内联在此，函数保持自包含
            // —— test-voice.mjs 会把这个函数的源码单独 eval 出来测。
            if (end < piece.text.length && end - i > 1) {
              const last = piece.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            }
            out.push(piece.text.slice(i, end));
            i += end > i ? end - i : safeMax;
          }
        }
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判断字符是否属于“中文汉字”范围，用于识别空格分句意图。
  // 注意：这里只认汉字，不认中文标点/全角符号，避免“你好， 世界”这种 AI 排版空格被误拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不会主动用空格，因此 AI 回复里的空格视为分条信号。
  // 空格两侧只要有一侧是中文/中文标点，就按分条处理（包括中英文/数字之间的空格）。
  // 注意：该逻辑只用于一代 reserved 的自动转发文本；二代 reserved2 不走这里，二代必须显式用数组分条。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格两侧只要有一侧是汉字，就视为分条信号。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句逻辑：分句权交给 AI。
  // AI 用空格表示“这里要分成下一条消息”，桥接按空格拆条；
  // 不想分条时用标点连接、不加空格即可。单条消息只做 maxReplyChars（默认 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 关闭分条：整条作为一条消息发送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含换行）拆成候选消息；每个候选再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分条发送：与本会话的 sendToQQ 共用同一条发送链，严格顺序；条间随机间隔，
  // 有概率使用长间隔（错落感）；最后一条后不再 sleep。
  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const [kind, id] = key.split(':');
    let min, max, longProb = 0, longMin = 0, longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const cfg = socialCfgOrMin;
      min = Math.max(0, Number(cfg.burstIntervalMinMs) || 1000);
      max = Math.max(min, Number(cfg.burstIntervalMaxMs) || min);
      longProb = Math.min(1, Math.max(0, Number(cfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(cfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(cfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const sent = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      const isLast = i === messages.length - 1;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          const stickerSplit = parseStickerMarkers(msg);
          if (stickerSplit.text) {
            const outText = varyIfRepeated(key, stickerSplit.text, { commit: false });
            if (kind === 'private') await withTimeout(bot.sendPrivateMessage(Number(id), text(escapeCqText(outText))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
            else await withTimeout(bot.sendGroupMessage(Number(id), text(escapeCqText(outText))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
            rememberSentText(key, stickerSplit.text);
          }
          if (stickerSplit.refs.length > 0) await sendStickerRefs(kind, id, stickerSplit.refs.slice(0, 1), {});
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          // 与 sendToQQ 同样的失败记账。少了这一步，调用方 `lastSendSucceeded(key)`
          // 会把「一条都没发出去」当成「我已经说过话了」：刷新 lastActiveMessageAt /
          // lastAiReplyAt 并抑制后续接话，而群里什么都没收到 —— 静默丢回复。
          lastSendFailed.set(key, true);
        });
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        sendChain = sendChain.then(() => sleep(delay));
      }
    }
    return rememberSendChain(key, sendChain).then(() => sent);
  }


  // 语音标记专用发送：直接发 record 段，**绝不能**走 sendVoiceV2。
  // 原因：标记是在 sendChain 的链任务内部被处理的（sendMessagesV2 → onebotSend），
  // 而 sendVoiceV2 会把自己再排进同一条 sendChain 并 await——那是自我互锁，
  // 结果就是语音永远发不出、这轮消息永远不返回（现象：合成成功但没有任何发送日志）。
  async function sendVoiceDirectV2(key, filePath) {
    const [kind, id] = String(key).split(':');
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const seg = { type: 'record', data: { file: filePath } };
    const params = kind === 'private'
      ? { user_id: Number(id), message: [seg] }
      : { group_id: Number(id), message: [seg] };
    const res = await fetch(httpUrl + '/' + action, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: 'Bearer ' + cfg.snowluma.accessToken } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(60000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error('OneBot ' + action + ' 语音失败: ' + (body.wording || body.retcode || res.status));
    }
    try { voiceBudgetCommit(key); } catch {}
    log('[voice] ' + key + ' 已发送标记语音 ' + path.basename(filePath));
    return body.data;
  }

  // 正文里的 [voice:要说的话] / [语音:要说的话]：桥接用本机 TTS 合成后单独发语音条。
  // 作用是给模型一条「不需要额外工具就能开口」的路——MCP 侧 qq_send_voice 是否挂在
  // 她的工具面里取决于 MCP 进程启动时的开关，标记法不受这个限制。
  function parseVoiceMarkersV2(text) {
    const src = String(text ?? '');
    const texts = [];
    const re = /\[(?:voice|语音)\s*[:：]\s*([^\]]{1,200})\]/gi;
    const out = src
      .replace(re, (m0, t) => { const v = String(t ?? '').trim(); if (v) texts.push(v); return ''; })
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    return { text: out, texts };
  }

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允许正整数 QQ 号，禁止 @all，避免被滥用成 @全体成员
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const rawMessage = String(message ?? '');
    const hasKnownToken = hasKnownTokenFragment(rawMessage);
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    // 语音标记先剥（[voice:…]），再剥表情标记，正文照常发，标记本身绝不进 QQ 气泡。
    const voiceSplit = voiceCfg().enabled ? parseVoiceMarkersV2(rawMessage) : { text: rawMessage, texts: [] };
    // 表情包标记 [sticker:名字]：先剥出来，正文照常发，标记本身绝不进 QQ 气泡。
    const stickerSplit = parseStickerMarkers(voiceSplit.text);
    const plainMessage = varyIfRepeated(kind + ':' + id, stickerSplit.text, { commit: false });
    if (plainMessage) segments.push({ type: 'text', data: { text: escapeCqText(plainMessage) } });
    // 只有语音标记、没有正文：直接发语音，不要发一条空气泡。
    if (segments.length === 0 && stickerSplit.refs.length === 0 && voiceSplit.texts.length > 0) {
      for (const t of voiceSplit.texts.slice(0, 2)) {
        try {
          const made = await synthesizeVoiceForV2(t, { convKey: kind + ':' + id, atUserId, replyToMessageId });
          await sendVoiceDirectV2(kind + ':' + id, made.path);
        } catch (e) { log('[voice] 标记语音发送失败: ' + (e?.message || e)); }
      }
      return { message_id: null, voiceOnly: true };
    }
    // 只有标记、没有正文时不必发一条空文本，直接发表情（引用段仍保留在表情上）。
    if (segments.length === 0 && stickerSplit.refs.length > 0) {
      await sendStickerRefs(kind, id, stickerSplit.refs, { replyToMessageId });
      return { message_id: null, stickerOnly: true };
    }
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
      throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    // 正文发出去了，再补语音条（最多两条，失败只记日志，不影响已送达的正文）。
    if (plainMessage) rememberSentText(kind + ':' + id, stickerSplit.text);
    if (voiceSplit.texts.length > 0) {
      for (const t of voiceSplit.texts.slice(0, 2)) {
        try {
          const made = await synthesizeVoiceForV2(t, { convKey: kind + ':' + id, atUserId, replyToMessageId });
          await sendVoiceDirectV2(kind + ':' + id, made.path);
        } catch (e) { log('[voice] 标记语音发送失败: ' + (e?.message || e)); }
      }
    }
    // 正文发出去了，再补表情：一条回复最多带一张，失败只记日志，不影响已经送达的正文。
    if (stickerSplit.refs.length > 0) {
      await sendStickerRefs(kind, id, stickerSplit.refs.slice(0, 1), {});
    }
    return body.data;
  }

  // ── 图片/表情字节解析（供一代自动内联与二代按需工具） ────────────────────
  function mimeFromBuffer(buf) {
    if (!buf || buf.length < 12) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return 'image/jpeg';
  }

  function mimeFromUrl(url, fallback = 'image/jpeg') {
    try {
      const pathname = new URL(String(url)).pathname.toLowerCase();
      if (pathname.endsWith('.png')) return 'image/png';
      if (pathname.endsWith('.webp')) return 'image/webp';
      if (pathname.endsWith('.gif')) return 'image/gif';
      if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'image/jpeg';
    } catch {}
    return fallback;
  }

  // 解析常见图片宽高（PNG/JPEG/GIF；WebP 暂不解析返回 null）。
  // 用于限制“图片炸弹”的解码像素量。
  function getImageDimensions(buf) {
    if (!buf || buf.length < 24) return null;
    try {
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
      }
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        let offset = 2;
        while (offset + 9 < buf.length) {
          if (buf[offset] !== 0xff) { offset += 1; continue; }
          const marker = buf[offset + 1];
          if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
          const len = buf.readUInt16BE(offset + 2);
          if (len < 2) return null;
          // SOF0-SOF15（排除 DHT C4、DAC CC、DNL DC、DRI DD）
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
          }
          offset += 2 + len;
        }
      }
      // WebP：解析 VP8X / VP8L / VP8 三种容器，避免“图片炸弹”绕过像素上限。
      if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const fourcc = buf.toString('ascii', 12, 16);
        if (fourcc === 'VP8X' && buf.length >= 30) {
          const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
          const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
          return { width, height };
        }
        if (fourcc === 'VP8L' && buf.length >= 25) {
          const bits = [buf[21], buf[22], buf[23], buf[24]];
          const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
          const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
          return { width, height };
        }
        if (fourcc === 'VP8 ' && buf.length >= 30) {
          const width = buf.readUInt16LE(26) & 0x3fff;
          const height = buf.readUInt16LE(28) & 0x3fff;
          return { width, height };
        }
      }
    } catch {}
    return null;
  }

  function base64FromMaybe(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s) return null;
    if (s.startsWith('base64://')) return s.slice('base64://'.length).replace(/\s/g, '');
    if (s.startsWith('data:image/')) {
      const idx = s.indexOf(',');
      if (idx >= 0) return s.slice(idx + 1).replace(/\s/g, '');
    }
    // 纯 base64（允许少量空白）
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return s.replace(/\s/g, '');
    return null;
  }

  // 媒体上限（config.json 可调，但必须收敛到安全区间）：
  //   maxBytes  —— 单条消息里图片/表情的总字节上限。8MB 能覆盖绝大多数动图表情；
  //                太大会让 base64 常驻内存（×1.33）并拖慢 DSH 上传。
  //   maxPixels —— 单张图解码像素上限（防图片炸弹），与 DSH 的 64MP 默认一致。
  //   maxCount  —— 单条消息最多处理几张（防止一次 @ 带 20 张图把模型上下文撑爆）。
  const maxMediaBytesLimit = (() => {
    const n = Number(cfg.socialV2?.media?.maxBytes);
    return Number.isFinite(n) && n > 0 ? Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Math.round(n))) : 8 * 1024 * 1024;
  })();
  const MAX_MEDIA_COUNT = (() => {
    const n = Number(cfg.socialV2?.media?.maxCount);
    return Number.isFinite(n) && n > 0 ? Math.min(8, Math.max(1, Math.round(n))) : 5;
  })();
  const MAX_MEDIA_BYTES = maxMediaBytesLimit; // 单条消息图片总字节上限
  // 媒体抓取的端口白名单：只允许常规 Web 端口（与 web-search 的 web_fetch 对齐）。
  //
  // SSRF 判定只看「地址是不是内网」，不看端口 —— 一个**公网可达**的非常规端口
  // （某内网服务通过端口映射暴露在 8081/9200 之类）在地址判定看来是合法的，
  // 于是能被拿来探测。端口白名单把"能抓什么"收窄到常规 Web 端口，与地址判定互补。
  const MEDIA_FETCH_ALLOW_PORTS = [80, 443, 8080, 8443];
  const MAX_MEDIA_PIXELS = (() => {
    const n = Number(cfg.socialV2?.media?.maxPixels);
    return Number.isFinite(n) && n > 0 ? Math.min(64_000_000, Math.max(1_000_000, Math.round(n))) : 64_000_000;
  })(); // 单张图片像素上限，防止“图片炸弹”解码拖垮 DSH
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  // ── 喂给模型的那一份：体积与动图形态归一化 ────────────────────────────────
  //
  // 为什么必须在这里动手（而不是"让 DSH 自己处理"）：
  //   ① DSH 的 MCP 图片入口用正则校验 base64，实测量级 ≥4,474,880 字符（原始字节 ≥3.20 MiB）
  //      必抛 RangeError: Maximum call stack size exceeded，工具结果被降级成
  //      `[image unavailable: image/gif; Maximum call stack size exceeded; …]` —— 模型只看到一行错误。
  //      而下面的 MAX_MEDIA_BYTES 是**抓取**上限（默认 8 MiB），故意留着不动：
  //      得先把大图抓下来，才有机会压小它。
  //   ② DSH 对 image/gif 一律归一化成单帧，模型永远只看第一帧，且不知道那是动图。
  //      动图在桥接侧抽帧拼图后，信息量反而更高（实测 4.83MB/200 帧 → 92KB/269ms）。
  //
  // 上限默认值见 media-normalize.js 的 MEDIA_DEFAULTS；config.json 的 socialV2.media 可覆盖。
  // ⚠️ 只用于**喂模型**的出口。collectStickerV2 走 fetchOneBotImage 的原始字节，不能经过这里，
  //    否则收藏下来的表情会变成拼图/降采样版本。
  const modelMediaLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.normalize !== false,
      maxModelBytes: m.maxModelBytes,
      maxLongEdge: m.maxLongEdge,
      gifFrames: m.gifFrames,
      gifTile: m.gifTile,
      timeoutMs: m.normalizeTimeoutMs,
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null
    };
  })();

  // 视频抽帧（QQ 视频 → N 帧拼图给视觉模型）：参数同样走 config.json 的 socialV2.media。
  const videoLimits = (() => {
    const m = cfg.socialV2?.media ?? {};
    return {
      enabled: m.videoEnabled !== false,
      maxBytes: m.videoMaxBytes ?? VIDEO_DEFAULTS.maxBytes,
      maxSeconds: m.videoMaxSeconds ?? VIDEO_DEFAULTS.maxSeconds,
      frames: m.videoFrames ?? VIDEO_DEFAULTS.frames,
      cols: m.videoCols ?? VIDEO_DEFAULTS.cols,
      rows: m.videoRows ?? VIDEO_DEFAULTS.rows,
      tileWidth: m.videoTileWidth ?? VIDEO_DEFAULTS.tileWidth,
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null
    };
  })();

  /**
   * 把一张已抓到的图片整理成模型可安全消费的形态。
   * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string, error?:string}>}
   *          ok=false 表示"压不到可用体积"——调用方必须把它变成一句可读的失败原因，
   *          绝不发注定被 DSH 丢掉的字节（那样模型只会看到看不懂的英文错误）。
   */
  async function toModelMedia(buffer, mimeType, label = '图片') {
    const out = await normalizeImageForModel(buffer, mimeType, { ...modelMediaLimits, label });
    if (!out.ok) {
      log(`[media] ${label} 不提供：${out.error}`);
      return out;
    }
    if (out.note) log(`[media] ${label}: ${out.note}`);
    return out;
  }

  function isSafeLocalMediaPath(filePath) {
    try {
      const real = fs.realpathSync(String(filePath));
      const homeDir = cfg.snowluma?.homeDir ? String(cfg.snowluma.homeDir) : null;
      if (!homeDir) return false;
      const realHome = fs.realpathSync(homeDir);
      return real === realHome || real.startsWith(realHome + path.sep);
    } catch {
      return false;
    }
  }

  // OneBot 图片 file 字段只应接受简单缓存文件名；拒绝路径、URL、盘符、协议前缀等，
  // 防止把任意本地路径/内网 URL 交给网关 get_image 造成 SSRF/任意文件读取。
  function isProbablySafeImageFileRef(file) {
    const s = String(file ?? '').trim();
    if (!s || s.length > 512) return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/[\\/]/.test(s)) return false;
    if (/^[a-zA-Z]:/.test(s)) return false;
    if (/^(file|https?|base64|data):/i.test(s)) return false;
    if (s.includes('..')) return false;
    return /^[\w.+=@-]+$/.test(s);
  }

  // QQ 表情包 CDN 的地址可以只靠 emoji_id 推出来（实测形态：
  // https://gxh.vip.qq.com/club/item/parcel/item/<id 前两位>/<id>/raw300.gif）。
  // 市场表情不在网关缓存里（get_image 返回 image not found in cache），url 又可能缺失，
  // 这条兜底能救回这一类；只接受纯十六进制 id，绝不把任意字符串拼进 URL。
  function emojiCdnCandidates(emojiId) {
    const id = String(emojiId ?? '').trim();
    if (!/^[0-9a-f]{16,64}$/i.test(id)) return [];
    return [`https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`];
  }

  // 有些网关不带 emoji_id，但 file 名里就嵌着它（实测 "f9-<32 位 hex>.gif"）。
  function emojiIdFromFileName(file) {
    const match = /(?:^|[^0-9a-f])([0-9a-f]{32})\.(?:gif|png|jpe?g|webp)$/i.exec(String(file ?? '').trim());
    return match ? match[1] : '';
  }

  /** 校验一张图片字节：格式、大小（调用方已限）、像素上限；不通过返回 null。 */
  function acceptImageBuffer(buf, label = '图片') {
    if (!buf || !buf.length) return null;
    if (!looksLikeImageBuffer(buf)) {
      log(`${label}不是有效图片（PNG/JPEG/GIF/WebP），已跳过`);
      return null;
    }
    const dims = getImageDimensions(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`${label}像素超限，已跳过（${dims.width}x${dims.height}）`);
      return null;
    }
    return { buffer: buf, mimeType: mimeFromBuffer(buf) };
  }

  // 同一张图的字节只该从网关拿一次：识图 prefetch（autoRecognitionHint）为了喂 trace.moe
  // 已经把字节取下来了，模型随后显式「看这张图」若再打一次网关就是纯浪费（日志里能复现
  // 一个重复取图的用例）。这里只缓存"已经校验过、可以安全出图"的字节，条目少、TTL 短，
  // 避免把聊天图片长期留在内存里。
  const mediaBytesCache = new Map();
  const MEDIA_BYTES_TTL_MS = 5 * 60e3;
  const MEDIA_BYTES_MAX_ENTRIES = 6;
  function rememberMediaBytes(file, value) {
    const key = String(file ?? '');
    if (!key || !value?.buffer || value.buffer.length > MAX_MEDIA_BYTES) return;
    mediaBytesCache.delete(key);
    mediaBytesCache.set(key, { at: Date.now(), buffer: value.buffer, mimeType: value.mimeType });
    while (mediaBytesCache.size > MEDIA_BYTES_MAX_ENTRIES) {
      const oldest = mediaBytesCache.keys().next();
      if (oldest.done) break;
      mediaBytesCache.delete(oldest.value);
    }
  }
  function recallMediaBytes(file) {
    const key = String(file ?? '');
    if (!key) return null;
    const hit = mediaBytesCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > MEDIA_BYTES_TTL_MS) {
      mediaBytesCache.delete(key);
      return null;
    }
    return { buffer: hit.buffer, mimeType: hit.mimeType };
  }

  async function fetchOneBotImage(media) {
    // 表情包（市场/收藏表情）优先走 CDN：get_image 对市场表情必然失败
    // （SnowLuma 缓存里没有该文件），先试 URL 能省一次失败往返，也更可靠。
    const emojiId = String(media.emojiId || emojiIdFromFileName(media.file) || '');
    const isSticker = media.kind === 'sticker' || !!emojiId || String(media.subType || '') === '1';
    const label = isSticker ? '表情' : '图片';
    // 命中缓存就别再去网关：字节已经校验过（acceptImageBuffer / 像素上限都过了）。
    const cachedBytes = recallMediaBytes(media.file);
    if (cachedBytes) return cachedBytes;
    const failures = [];
    const urls = [];
    const pushUrl = (raw) => {
      const s = String(raw ?? '').trim();
      if (!/^https?:\/\//i.test(s) || urls.includes(s)) return;
      urls.push(s);
    };
    pushUrl(media.url);
    for (const candidate of emojiCdnCandidates(emojiId)) pushUrl(candidate);

    const tryUrls = async () => {
      for (const url of urls) {
        try {
          const fetched = await safeFetchBuffer(url, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          const accepted = acceptImageBuffer(fetched.buffer, `${label} URL `);
          if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(url) };
          failures.push(`${url} 不是有效图片`);
        } catch (error) {
          failures.push(`${url}: ${error?.message ?? error}`);
        }
      }
      return null;
    };
    // 只有 file 是安全缓存文件名时才允许交给网关（防任意路径/内网 URL 注入）。
    const tryGetImage = async () => {
      if (!(media.kind === 'image' || media.kind === 'sticker')) return null;
      if (!media.file || !isProbablySafeImageFileRef(media.file)) return null;
      try {
        const info = await bot.getImage({ file: String(media.file) });
        const obj = info && typeof info === 'object' ? info : {};
        const base64 = base64FromMaybe(obj.data) || base64FromMaybe(obj.base64) || base64FromMaybe(obj.file);
        if (base64) {
          // 粗略估计 base64 解码后大小，超限直接拒绝，避免超大字符串撑爆内存
          if (base64.length * 3 / 4 <= MAX_MEDIA_BYTES) {
            const accepted = acceptImageBuffer(Buffer.from(base64, 'base64'), 'get_image 返回的图片');
            if (accepted) return accepted;
          } else {
            log(`get_image 返回的图片 base64 超限，已跳过（${Math.round(base64.length * 3 / 4 / 1024)}KB）`);
          }
        }
        if (obj.url) {
          try {
            const fetched = await safeFetchBuffer(String(obj.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, 'get_image URL 图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(obj.url) };
          } catch (error) {
            failures.push(`get_image url: ${error?.message ?? error}`);
          }
        }
        if (typeof obj.file === 'string' && !obj.file.startsWith('base64://') && fs.existsSync(obj.file) && isSafeLocalMediaPath(obj.file)) {
          const stat = fs.statSync(obj.file);
          if (stat.size > MAX_MEDIA_BYTES) {
            log(`本地图片文件超限，已跳过（${Math.round(stat.size / 1024)}KB）`);
          } else {
            const accepted = acceptImageBuffer(fs.readFileSync(obj.file), '本地图片');
            if (accepted) return accepted;
          }
        }
      } catch (error) {
        failures.push(`get_image: ${error?.message ?? error}`);
      }
      return null;
    };

    const result = isSticker
      ? (await tryUrls()) ?? (await tryGetImage())
      : (await tryGetImage()) ?? (await tryUrls());
    if (result) {
      rememberMediaBytes(media.file, result);
      return result;
    }
    if (failures.length) {
      log(`[media] ${label}获取失败（${failures.length} 次尝试）：${failures.slice(0, 3).join(' | ')}`);
    }
    return null;
  }

  /**
   * 取 QQ 视频原始字节：优先段里的 http url，其次走 OneBot HTTP 的 get_file。
   * 不做图片校验（视频交给 ffmpeg 解码）；超过 videoLimits.maxBytes 直接拒绝。
   */
  async function fetchOneBotVideo(media) {
    const failures = [];
    const max = videoLimits.maxBytes;
    const directUrl = String(media.url ?? '').trim();
    if (/^https?:\/\//i.test(directUrl)) {
      try {
        const fetched = await safeFetchRawBuffer(directUrl, max);
        if (fetched?.buffer?.length) return fetched;
        failures.push('url 返回空内容');
      } catch (error) {
        failures.push(`url: ${error?.message ?? error}`);
      }
    }
    const base = String(cfg.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const token = String(cfg.snowluma?.accessToken ?? '');
    const fileRef = String(media.file ?? '').trim();
    if (fileRef) {
      try {
        const res = await fetch(`${base}/get_file`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ file: fileRef, file_id: fileRef }),
          signal: AbortSignal.timeout(15000)
        });
        const j = await res.json().catch(() => null);
        const data = j?.data ?? {};
        if (data.base64) {
          const buf = Buffer.from(String(data.base64), 'base64');
          if (buf.length > 0 && buf.length <= max) return { buffer: buf, mimeType: 'video/mp4' };
        }
        if (data.url) {
          const fetched = await safeFetchRawBuffer(String(data.url), max);
          if (fetched?.buffer?.length) return fetched;
        }
        if (typeof data.file === 'string' && data.file && fs.existsSync(data.file) && isSafeLocalMediaPath(data.file)) {
          const stat = fs.statSync(data.file);
          if (stat.size > 0 && stat.size <= max) return { buffer: fs.readFileSync(data.file), mimeType: 'video/mp4' };
        }
        failures.push(`get_file 没有可用地址（retcode=${j?.retcode ?? '?'}）`);
      } catch (error) {
        failures.push(`get_file: ${error?.message ?? error}`);
      }
    }
    throw new Error(failures.length ? failures.slice(0, 2).join(' | ') : '视频没有可下载的地址');
  }

  /** 视频 → 模型可消费的帧拼图。返回 { buffer, mimeType, note } 或 { error }。 */
  async function videoMediaPart(media) {
    let fetched;
    try {
      fetched = await fetchOneBotVideo(media);
    } catch (error) {
      return { error: `视频下载失败：${error?.message ?? error}` };
    }
    const grid = await videoToFrameGrid(fetched.buffer, {
      ...videoLimits,
      mimeType: fetched.mimeType || 'video/mp4',
      file: media.file
    });
    if (!grid.ok) return { error: `视频抽帧失败：${grid.error}` };
    return { buffer: grid.buffer, mimeType: grid.mimeType, note: grid.note };
  }

  /** 把生成好的图片直接发到 QQ 会话（群/私聊）。 */
  // ── 发图前统一过尺寸：QQ 上传超大分辨率的图会静默失败（不回 message_id，报 no message receipt）。
  // 实测 1899×2847 / 465KB 的 JPG 发不出去，缩到长边 1600（154KB）立刻成功；1080×1619 原样能发。
  // 所以阈值定 1800：超过就用 ffmpeg 缩到 1600 再发，转 JPEG 质量 3。
  const QQ_IMG_MAX_EDGE = 1800;
  function imagePixelSize(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), ext: 'png' };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), ext: 'jpg' };
        }
        i += 2 + len;
      }
    }
    return null;
  }
  async function shrinkImageForQQ(buffer) {
    const size = imagePixelSize(buffer);
    if (!size) return buffer;
    if (size.w <= QQ_IMG_MAX_EDGE && size.h <= QQ_IMG_MAX_EDGE) return buffer;
    const ffmpeg = String(cfg.voice?.ffmpegPath || 'ffmpeg');
    const tmpIn = path.join(STATE_DIR, '_qq_img_in.' + size.ext);
    const tmpOut = path.join(STATE_DIR, '_qq_img_out.jpg');
    fs.writeFileSync(tmpIn, buffer);
    try {
      await new Promise((resolve, reject) => {
        execFile(ffmpeg, [
          '-y', '-loglevel', 'error', '-i', tmpIn,
          // 别用 min(a,b) 表达式：filtergraph 里逗号是链分隔符，必须写成 \, 才不会被切断。
          // 按长短边决定缩放方向，-2 让另一边自动按比例取偶数，最稳。
          '-vf', size.w >= size.h ? ('scale=' + QQ_IMG_MAX_EDGE + ':-2') : ('scale=-2:' + QQ_IMG_MAX_EDGE),
          '-q:v', '3', tmpOut
        ], { timeout: 25000 }, (error) => (error ? reject(error) : resolve()));
      });
      const out = fs.readFileSync(tmpOut);
      if (!out.length) return buffer;
      log('[发图] 原图 ' + size.w + 'x' + size.h + ' 超尺寸，已缩到长边 ' + QQ_IMG_MAX_EDGE + '（' + Math.round(buffer.length / 1024) + 'KB → ' + Math.round(out.length / 1024) + 'KB）');
      return out;
    } catch (error) {
      log('[发图] 缩图失败（照原样发）：' + (error?.message ?? error));
      return buffer;
    } finally {
      try { fs.unlinkSync(tmpIn); } catch {}
      try { fs.unlinkSync(tmpOut); } catch {}
    }
  }
  async function sendImageToQQ(key, buffer) {
    const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!m) throw new Error('会话 key 格式应为 group:群号 或 private:QQ号');
    const finalBuf = await shrinkImageForQQ(buffer);
    const seg = { type: 'image', data: { file: 'base64://' + finalBuf.toString('base64') } };
    // 一定要把 message_id 带回来并记账：大肥鱼最爱发的就是图，图撤不掉等于撤回功能废一半。
    const doSend = () => (m[1] === 'group'
      ? withTimeout(bot.sendGroupMessage(Number(m[2]), [seg]), SEND_TIMEOUT_MS, 'QQ 发送图片')
      : withTimeout(bot.sendPrivateMessage(Number(m[2]), [seg]), SEND_TIMEOUT_MS, 'QQ 发送图片'));
    let sent;
    try {
      sent = await doSend();
    } catch (error) {
      // QQ 偶尔不回 message_id（连着发图、风控窗口内都会这样），隔 2.5 秒再试一次，还不行才抛。
      const msg = String(error?.message ?? error);
      if (!/receipt|not confirmed/i.test(msg)) throw error;
      log('[发图] 没拿到回执，2.5 秒后重试一次：' + msg.slice(0, 90));
      await new Promise((resolve) => setTimeout(resolve, 2500));
      sent = await doSend();
    }
    recordOutboundMessageId(key, sent?.message_id ?? null, { kind: 'image', preview: '[图片]' });
    return sent;
  }

  // ── 大肥鱼表情包（dsh-nekowhale-stickers 的桥接侧落地）────────────────────
  // 正文里的 [sticker:名字] 由 ./nekowhale-stickers.js 解析并懒下载到 state/nekowhale/packs/，
  // 这里只负责「名字 → 一张 image 段发出去」。OneBot/NapCat 认 image 段的 sub_type:1 为表情，
  // 个别实现不认就退回普通图片段（同一张图，只是可能显示成图片而非收藏表情）。
  const STICKER_MAX_BYTES = 12 * 1024 * 1024;

  async function onebotPostMessage(kind, id, segments) {
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(httpUrl + '/' + action, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: 'Bearer ' + cfg.snowluma.accessToken } : {})
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(20000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error('OneBot ' + action + ' 失败: ' + (body.wording || body.retcode || res.status));
    }
    return body.data;
  }

  /** 把若干表情引用（名字/情绪/情绪码/stem）实际发到会话里。最多两张，单张失败不影响其它。 */
  async function sendStickerRefs(kind, id, refs, { replyToMessageId = null } = {}) {
    for (const ref of (refs ?? []).slice(0, 2)) {
      try {
        const item = await resolveSticker(ref);
        if (!item) {
          log('[表情包] 目录里没有「' + ref + '」，已跳过');
          continue;
        }
        const file = await ensureStickerFile(item);
        const buffer = fs.readFileSync(file);
        if (buffer.length > STICKER_MAX_BYTES) {
          log('[表情包] ' + item.stem + ' 过大（' + Math.round(buffer.length / 1048576) + 'MB），已跳过');
          continue;
        }
        const rid = replyToMessageId === undefined || replyToMessageId === null ? '' : String(replyToMessageId).trim();
        const head = /^-?[1-9]\d*$/.test(rid) ? [{ type: 'reply', data: { id: rid } }] : [];
        const b64 = 'base64://' + buffer.toString('base64');
        try {
          await onebotPostMessage(kind, id, [...head, { type: 'image', data: { file: b64, sub_type: 1 } }]);
        } catch (error) {
          if (!/sub_type/i.test(String(error?.message ?? ''))) throw error;
          await onebotPostMessage(kind, id, [...head, { type: 'image', data: { file: b64 } }]);
        }
        log('[表情包] 已发送 ' + item.stem + '（' + Math.round(buffer.length / 1024) + 'KB）→ ' + kind + ':' + id);
      } catch (error) {
        log('[表情包] 发送「' + ref + '」失败: ' + (error?.message ?? error));
      }
    }
  }

  async function fetchFaceMedia(media) {
    const faceId = Number(media.faceId);
    // 系统小表情（face 段）：只有数字 id 才有对应实体；拿不到时至少保留 summary 文案。
    const fallbackText = media.summary ? `[表情:${media.summary}]` : `[表情#${media.faceId}]`;
    if (!Number.isInteger(faceId)) return { text: fallbackText };
    try {
      const face = await bot.fetchFaceEntity(faceId);
      if (face && typeof face === 'object') {
        const desc = face.q_des || (Array.isArray(face.emoji_name_alias) && face.emoji_name_alias[0]) || '';
        if (face.url) {
          try {
            const fetched = await safeFetchBuffer(String(face.url), MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
            const accepted = acceptImageBuffer(fetched.buffer, '表情图片');
            if (accepted) return { ...accepted, mimeType: accepted.mimeType || mimeFromUrl(face.url), text: desc ? `[表情:${desc}]` : '' };
          } catch (error) {
            log(`表情图片抓取失败: ${error?.message ?? error}`);
          }
        }
        return { text: desc ? `[表情:${desc}]` : fallbackText };
      }
    } catch (error) {
      log(`fetchFaceEntity 失败: ${error?.message ?? error}`);
    }
    return { text: fallbackText };
  }

  async function resolveMediaList(mediaList) {
    const parts = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        parts.push({ type: 'text', text: `[图片/表情 ${index}（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）]` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'video') {
        const v = await videoMediaPart(media);
        if (v.buffer) {
          if (totalBytes + v.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[视频${index}（帧图总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += v.buffer.length;
          parts.push({ type: 'text', text: `[视频${index}]` });
          if (v.note) parts.push({ type: 'text', text: `（${v.note}）` });
          parts.push({ type: 'image', mediaType: v.mimeType, data: v.buffer.toString('base64'), name: `qq-video-${index}.jpg` });
        } else {
          parts.push({ type: 'text', text: `[视频${index}（${v.error}）]` });
        }
        continue;
      }
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `[表情${index}（图片总大小超限，已跳过）]` });
            continue;
          }
          totalBytes += prep.buffer.length;
          if (face.text) parts.push({ type: 'text', text: face.text });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `face-${media.faceId}.${(prep.mimeType || 'png').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          // 压不到可用体积：明确说明原因，别让模型对着「（获取失败）」瞎猜。
          parts.push({ type: 'text', text: `[表情${index}（${prep.error}）]` });
        } else {
          parts.push({ type: 'text', text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const sticker = media.kind === 'sticker';
        const summary = sticker && media.summary ? `:${String(media.summary).slice(0, 20)}` : '';
        const label = sticker ? (summary ? `[表情${summary}]` : `[表情${index}]`) : `[图片${index}]`;
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${label}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            parts.push({ type: 'text', text: `${label}（图片总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          parts.push({ type: 'text', text: label });
          if (prep.note) parts.push({ type: 'text', text: `（${prep.note}）` });
          parts.push({ type: 'image', mediaType: prep.mimeType, data: prep.buffer.toString('base64'), name: `qq-${sticker ? 'sticker' : 'image'}-${index}.${(prep.mimeType || 'image/jpeg').split('/')[1]}` });
        } else if (prep && !prep.ok) {
          parts.push({ type: 'text', text: `${label}（${prep.error}）` });
        } else {
          parts.push({ type: 'text', text: `${label}（获取失败）` });
        }
      }
    }
    return parts;
  }

  async function fetchMediaData(mediaList) {
    const out = [];
    let index = 0;
    let totalBytes = 0;
    for (const media of Array.isArray(mediaList) ? mediaList : []) {
      index += 1;
      if (index > MAX_MEDIA_COUNT) {
        out.push({ index, kind: media?.kind === 'face' ? 'face' : (media?.kind === 'sticker' ? 'sticker' : 'image'), text: `（超过单条上限 ${MAX_MEDIA_COUNT}，已跳过）` });
        continue;
      }
      if (!media || typeof media !== 'object') continue;
      if (media.kind === 'video') {
        const v = await videoMediaPart(media);
        const base = {
          index,
          kind: 'video',
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {})
        };
        if (v.buffer) {
          if (totalBytes + v.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: '（视频帧图总大小超限，已跳过）' });
            continue;
          }
          totalBytes += v.buffer.length;
          out.push({ ...base, mimeType: v.mimeType, data: v.buffer.toString('base64'), text: v.note ? `（${v.note}）` : '' });
        } else {
          out.push({ ...base, text: `（${v.error}）` });
        }
        continue;
      }
      if (media.kind === 'face') {
        const face = await fetchFaceMedia(media);
        const prep = face.buffer ? await toModelMedia(face.buffer, face.mimeType, `表情#${media.faceId ?? index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: '（图片总大小超限，已跳过）' });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            index,
            kind: 'face',
            faceId: media.faceId ? String(media.faceId) : undefined,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: [face.text || '', prep.note ? `（${prep.note}）` : ''].filter(Boolean).join(' ')
          });
        } else if (prep && !prep.ok) {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: `（获取失败：${prep.error}）` });
        } else {
          out.push({ index, kind: 'face', faceId: media.faceId ? String(media.faceId) : undefined, text: face.text || `[表情#${media.faceId}]` });
        }
      } else {
        const img = await fetchOneBotImage(media);
        const kind = media.kind === 'sticker' ? 'sticker' : 'image';
        const noun = kind === 'sticker' ? '表情' : '图片';
        const base = {
          index,
          kind,
          ...(media.file ? { file: String(media.file) } : {}),
          ...(media.url ? { url: String(media.url) } : {}),
          ...(media.emojiId ? { emojiId: String(media.emojiId) } : {}),
          ...(media.summary ? { summary: String(media.summary) } : {}),
          ...(media.subType ? { subType: String(media.subType) } : {})
        };
        const prep = img?.buffer ? await toModelMedia(img.buffer, img.mimeType, `${noun}${index}`) : null;
        if (prep?.ok) {
          if (totalBytes + prep.buffer.length > MAX_MEDIA_BYTES) {
            out.push({ ...base, text: `（${noun}总大小超限，已跳过）` });
            continue;
          }
          totalBytes += prep.buffer.length;
          out.push({
            ...base,
            mimeType: prep.mimeType,
            data: prep.buffer.toString('base64'),
            text: prep.note ? `（${prep.note}）` : ''
          });
        } else if (prep && !prep.ok) {
          out.push({ ...base, text: `（${noun}获取失败：${prep.error}）` });
        } else {
          out.push({ ...base, text: `（${noun}获取失败）` });
        }
      }
    }
    return out;
  }

  function mediaHintFor(key, messageRef, mediaList) {
    if (!Array.isArray(mediaList) || mediaList.length === 0 || !messageRef) return '';
    if (currentMode === 'reserved2') {
      return `\n【图片/表情/视频】本条消息包含 ${mediaList.length} 个图片/表情/视频（消息ID=${messageRef}）。想看画面用 mcp__snowluma__qq_get_message_images（key 用上面那个，messageId 用 ${messageRef}，视频会自动抽帧拼图）；【默认先认一下】只要这张图是人像/立绘/coser 照/动漫截图，别急着开口，先调 mcp__snowluma__qq_image_lookup（key 用上面那个，messageId 用 ${messageRef}）——它去谷歌 Lens + Yandex 真反查，10~15 秒回来给你来源站、高清原图、X 账号，你拿到真名字再说话，比瞎猜强一百倍。表情包、梗图、聊天截图、你自己画的图不用认。认出来了就说真信息（名字/作品/出处/X 账号照 sites、handles 里的写）；确实搜不到就直说"这图我没搜到出处"，别硬编一个像模像样的答案。`;
    }
    return `\n【图片/表情/视频】本条消息包含 ${mediaList.length} 个图片/表情/视频（消息ID=${messageRef}）。`;
  }

  // ── 自动识图 / 热榜 ──────────────────────────────────────────────────────
  // 为什么放在桥接而不是只做成模型工具：
  // 1) 模型看图只能看到"金发、紫眼、白裙、荆棘冠"，角色名只存在于外部数据库；
  //    trace.moe 能用图片反查作品，比让模型自己瞎猜名字可靠得多。
  // 2) 模型侧工具要等宿主重载才生效，而桥接这边每次唤醒都能主动注入，立刻可用。
  // 3) 抖音热梗靠通用搜索永远滞后，直接拉热榜接口才是实时事实。
  const autoRecogCache = new Map();
  const AUTO_RECOG_TTL_MS = 6 * 3600e3;
  const AUTO_RECOG_MAX_PER_HOUR = 40;
  const autoRecogQuota = { hour: -1, count: 0 };

  async function autoRecognitionHint(mediaList) {
    const list = (Array.isArray(mediaList) ? mediaList : []).filter((m) => m && typeof m === 'object');
    const target = list.find((m) => m.kind !== 'face' && (m.kind === 'image' || m.kind === 'sticker' || m.kind === 'video' || (!m.kind && (m.url || m.file))));
    if (!target) return '';
    const cacheKey = String(target.file || target.url || '');
    if (!cacheKey) return '';
    const cached = autoRecogCache.get(cacheKey);
    if (cached && Date.now() - cached.at < AUTO_RECOG_TTL_MS) return cached.text;
    const hour = Math.floor(Date.now() / 3600e3);
    if (autoRecogQuota.hour !== hour) {
      autoRecogQuota.hour = hour;
      autoRecogQuota.count = 0;
    }
    if (autoRecogQuota.count >= AUTO_RECOG_MAX_PER_HOUR) return '';
    autoRecogQuota.count += 1;
    let text = '';
    try {
      const parts = await fetchMediaData([target]);
      const withData = parts.find((part) => part && typeof part.data === 'string' && part.data);
      if (!withData) return '';
      const buffer = Buffer.from(withData.data, 'base64');
      const res = await imageLookup({ buffer, maxResults: 3 });
      const top = (res.results || [])[0];
      if (top && top.similarity >= 0.7) {
        const t = top.title || {};
        const title = t.chinese || t.romaji || t.native || t.english || '(未知作品)';
        const chars = Array.isArray(top.characters) && top.characters.length ? top.characters.slice(0, 4).join(' / ') : '';
        text = `\n【自动识图（trace.moe，仅供参考）】这张图很像动画《${title}》的截图（相似度 ${top.similarity}${top.at ? '，约 ' + top.at : ''}${top.episode ? '，第 ' + top.episode + ' 集' : ''}）。${chars ? '该作品角色：' + chars + '。' : ''}相似度低于 0.85 时别当事实：用 mcp__web-search-safe__character_lookup / moegirl_page 再核对，或者直接问群友这是谁。`;
      } else if (top) {
        text = `\n【自动识图（trace.moe）】没过可靠阈值（最高相似度 ${top.similarity}），大概率是插画/AI 图/真人照片。按发色、瞳色、发饰、服装、画风自己描述特征，配合 mcp__web-search-safe__character_lookup / moegirl_page 反推；拿不准就问群友，绝对不要编名字。`;
      }
    } catch (error) {
      const msg = String(error?.message ?? error);
      // 额度冷却不是故障：lookup.js 已经落盘冷却窗口，这里既不该刷日志，
      // 也不该继续每张图都去试（本小时直接停手，恢复后自动续上）。
      const quota = /冷却中|额度已用完|quota/i.test(msg);
      if (quota) {
        if (autoRecogQuota.count < AUTO_RECOG_MAX_PER_HOUR) {
          log(`[识图] trace.moe 额度用完，自动反查已停（恢复后自动续上）：${msg.slice(0, 90)}`);
          autoRecogQuota.count = AUTO_RECOG_MAX_PER_HOUR;
        }
      } else {
        log(`[识图] 自动反查失败 ${String(cacheKey).slice(0, 80)}: ${msg}`);
      }
      return '';
    }
    if (text) autoRecogCache.set(cacheKey, { at: Date.now(), text });
    return text;
  }

  const hotTrendCache = { at: 0, text: '' };
  const HOT_TREND_TTL_MS = 30 * 60e3;
  async function refreshHotTrend() {
    if (Date.now() - hotTrendCache.at < HOT_TREND_TTL_MS) return;
    hotTrendCache.at = Date.now();
    try {
      const res = await hotList({ platforms: ['douyin', 'bilibili'], limit: 8 });
      const lines = [];
      const dy = res?.platforms?.douyin;
      const bl = res?.platforms?.bilibili;
      if (Array.isArray(dy)) for (const d of dy.slice(0, 6)) lines.push(`抖音 ${d.rank}. ${d.title}`);
      if (Array.isArray(bl)) for (const b of bl.slice(0, 4)) lines.push(`B站 ${b.rank}. ${b.title}`);
      hotTrendCache.text = lines.length
        ? `\n【现在在火的（每 30 分钟刷新；只在话题相关时自然带一句，别硬套）】\n${lines.join('\n')}`
        : '';
      log(`[热榜] 已刷新 ${lines.length} 条`);
    } catch (error) {
      hotTrendCache.text = '';
      log(`[热榜] 拉取失败：${error?.message ?? error}`);
    }
  }
  function hotTrendHint() {
    if (Date.now() - hotTrendCache.at > HOT_TREND_TTL_MS * 2) void refreshHotTrend();
    return hotTrendCache.text;
  }

  // 识图结果按「消息」缓存：消息一到就在后台算，唤醒时直接读缓存 ——
  // trace.moe 一次 1~3 秒、iqdb 十几秒，放在唤醒路径上会拖慢回复。
  const recogHints = new Map();
  function recogHintKeyFor(msg, media) {
    const id = msg?.messageId ? String(msg.messageId) : '';
    const file = Array.isArray(media) && media[0] ? String(media[0].file || media[0].url || '') : '';
    return id || file;
  }
  function prefetchRecognition(msg) {
    const media = Array.isArray(msg?.media) ? msg.media.filter((m) => m && m.kind !== 'face') : [];
    if (!media.length) return;
    const key = recogHintKeyFor(msg, media);
    if (!key || recogHints.has(key)) return;
    void autoRecognitionHint(media)
      .then((text) => {
        if (!text) return;
        recogHints.set(key, { at: Date.now(), text });
        if (recogHints.size > 300) {
          const oldest = recogHints.keys().next().value;
          if (oldest) recogHints.delete(oldest);
        }
        log(`[识图] 预取完成 ${key}`);
      })
      .catch(() => {});
  }
  function recogHintsForUnread(st) {
    const out = [];
    for (const m of (Array.isArray(st?.unread) ? st.unread : []).slice(-6)) {
      if (!m || !m.hasMedia) continue;
      const k = recogHintKeyFor(m, Array.isArray(m.media) ? m.media : []);
      const hit = k ? recogHints.get(k) : null;
      if (hit && hit.text) out.push(hit.text);
    }
    return out;
  }

  // ── 合并转发自动展开（消息一到就预取，唤醒时直接进提示词 + 图片作为 image 部分附上） ──
  // 为什么不等模型自己调 qq_get_forward_msg：她实测一次都没调过（state/tool-calls.jsonl 计数 0），
  // 群友丢一堆聊天记录过来，她只看见一句 "[转发消息 id=...]"，接不上话。
  const forwardHints = new Map();
  const forwardMaxForwards = () => Math.max(0, Math.min(5, Number(cfg.socialV2?.forward?.maxForwards) || 2));
  const forwardMaxMessages = () => Math.max(1, Math.min(50, Number(cfg.socialV2?.forward?.maxMessages) || 12));
  const forwardMaxChars = () => Math.max(20, Math.min(2000, Number(cfg.socialV2?.forward?.maxCharsPerMessage) || 200));
  const forwardMaxImages = () => Math.max(0, Math.min(6, Number(cfg.socialV2?.forward?.maxImages) || 3));

  async function fetchForwardPreview(fid) {
    const data = await bot.raw('get_forward_msg', { id: fid });
    const formatted = formatForwardResponse(data, {
      maxMessages: forwardMaxMessages(),
      maxCharsPerMessage: forwardMaxChars()
    });
    const media = [];
    const seen = new Set();
    for (const m of formatted.messages || []) {
      if (media.length >= forwardMaxImages()) break;
      for (const item of Array.isArray(m.media) ? m.media : []) {
        if (media.length >= forwardMaxImages()) break;
        if (!item || item.kind !== 'image') continue;
        const dedupe = String(item.url || item.file || '');
        if (!dedupe || seen.has(dedupe)) continue;
        seen.add(dedupe);
        media.push(item);
      }
    }
    return { formatted, media };
  }

  function prefetchForward(forwardIds) {
    const ids = (Array.isArray(forwardIds) ? forwardIds : []).slice(0, forwardMaxForwards());
    for (const raw of ids) {
      const fid = sanitizeForwardId(raw);
      if (!fid || forwardHints.has(fid)) continue;
      // 先占位：同一条转发被多条消息引用时不重复拉取。
      forwardHints.set(fid, { at: Date.now(), pending: true });
      void fetchForwardPreview(fid)
        .then(({ formatted, media }) => {
          forwardHints.set(fid, {
            at: Date.now(),
            text: forwardPreviewText(fid, formatted, { mediaCount: media.length }),
            media
          });
          if (forwardHints.size > 120) {
            const oldest = forwardHints.keys().next().value;
            if (oldest) forwardHints.delete(oldest);
          }
          log(`[转发] 预取完成 ${fid.slice(0, 24)}…（${formatted.total} 条 / ${media.length} 张图）`);
        })
        .catch((error) => {
          forwardHints.delete(fid);
          log(`[转发] 预取失败 ${fid.slice(0, 24)}…: ${error?.message ?? error}`);
        });
    }
  }

  async function forwardHintsForWake(st) {
    const ids = [];
    const pushIds = (m) => {
      for (const raw of (Array.isArray(m?.forwardIds) ? m.forwardIds : [])) {
        const fid = sanitizeForwardId(raw);
        if (fid && !ids.includes(fid)) ids.push(fid);
      }
    };
    // 扫的范围放宽一点：一次唤醒最多真的拉 forwardMaxForwards() 条，但找 id 是纯字符串操作，
    // 宁可多扫几条，也别因为转发压在 20 条未读的最前面而漏掉。
    for (const m of (Array.isArray(st?.unread) ? st.unread : []).slice(-30)) pushIds(m);
    for (const m of (Array.isArray(st?.recentMessages) ? st.recentMessages : []).slice(-12)) pushIds(m);
    const texts = [];
    const media = [];
    for (const fid of ids.slice(0, forwardMaxForwards())) {
      let hit = forwardHints.get(fid);
      if (!hit || hit.pending) {
        try {
          const { formatted, media: found } = await fetchForwardPreview(fid);
          hit = { at: Date.now(), text: forwardPreviewText(fid, formatted, { mediaCount: found.length }), media: found };
          forwardHints.set(fid, hit);
        } catch (error) {
          log(`[转发] 唤醒时展开失败 ${fid.slice(0, 24)}…: ${error?.message ?? error}`);
          continue;
        }
      }
      if (hit.text) texts.push(hit.text);
      for (const item of Array.isArray(hit.media) ? hit.media : []) {
        if (media.length >= forwardMaxImages()) break;
        media.push(item);
      }
    }
    return { texts, media };
  }

  // 旧版本 state/social-v2.json 里已经把视频存成了 kind:"image"（当时 safeMedia 会拍平）。
  // 读的时候按 file/url 再还原一次，这样不必等新消息才生效、也不用改历史文件。
  function reclassifyVideo(media) {
    if (!Array.isArray(media)) return media;
    return media.map((m) => (m && m.kind !== 'video' && m.kind !== 'face' && looksLikeVideo(m.file, m.url) ? { ...m, kind: 'video' } : m));
  }

  /**
   * 网关侧兜底：本地缓冲里没有这条消息的 media（引用的是很老的消息、或桥接重启后被裁掉），
   * 就用 get_msg 现取一次，从消息段里重新抽 media，并做归属校验（防止跨会话读取）。
   */
  async function findMessageMediaLive(key, ref) {
    const refStr = String(ref ?? '').trim();
    const km = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    const numericId = Number(refStr);
    if (!km || !Number.isSafeInteger(numericId)) return [];
    try {
      const raw = await bot.getMessage(numericId);
      if (!raw) return [];
      if (km[1] === 'group') {
        const gid = String(raw.group_id ?? raw.groupId ?? '');
        if (gid && gid !== km[2]) return [];
      } else {
        const uid = String(raw.user_id ?? raw.userId ?? raw?.sender?.user_id ?? raw?.sender?.userId ?? '');
        if (uid && uid !== km[2]) return [];
      }
      const segs = raw.message ?? raw.raw_message ?? [];
      if (typeof segs === 'string') return [];
      return reclassifyVideo(extractMediaFromSegments(segs));
    } catch (error) {
      log(`[media] 网关补取消息失败 ${key}#${refStr}: ${error?.message ?? error}`);
      return [];
    }
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 二代：消息对象上直接带 media（仅在确实存在二代会话状态时读取，避免为 gen1 创建影子状态）
    if (currentMode === 'reserved2' || socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread]) {
            const found = (Array.isArray(messages) ? messages : []).find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
            if (found && Array.isArray(found.media) && found.media.length) return reclassifyVideo(found.media);
          }
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return reclassifyVideo(hit);
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 时，尝试遍历所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return reclassifyVideo(media);
      }
    }
    return [];
  }

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 1000);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 3000);
        delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
      }
    }
    return delays;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const [kind, id] = key.split(':');
    const sent = [];
    const failed = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const useReply = i === 0 ? replyToMessageId : null;
      const useAt = i === 0 ? atUserId : null;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          const sendData = await onebotSend(kind, id, msg, useReply, useAt);
          const sentId = sendData?.message_id ?? null;
          recordOutboundMessageId(key, sentId, { kind: 'text', preview: msg });
          sent.push({ text: msg, messageId: sentId });
        })
        .catch((error) => {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          failed.push(error);
        });
      if (i < delays.length) {
        const d = delays[i];
        sendChain = sendChain.then(() => sleep(d));
      }
    }
    return rememberSendChain(key, sendChain).then(() => {
      if (failed.length > 0) {
        const err = new Error(`QQ 发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}`);
        err.sent = sent.slice();
        throw err;
      }
      return sent;
    });
  }

  // 审计范围：closed-agent 仅对 owner 私聊跳过；其余模式/会话一律审计
  function shouldAuditKey(key) {
    if (currentMode === 'closed-agent') {
      return !(key === `private:${String(cfg.ownerQQ ?? '')}`);
    }
    return true;
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key, { ai = false, explicitAllow = false } = {}) {
    const policy = sessionPolicy(key);
    const sessionId = state.sessions[key];
    return () => {
      if (ai && (shouldBlockSilentReply(key) || (currentMode === 'reserved2'
          && (socialV2.paused || cfg.socialV2?.enabled === false)))) {
        throw new Error('发送已取消：AI 已暂停、关闭或进入静默模式');
      }
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
      // 作息窗口：出站最后一道闸。哪怕回合是在窗口内起来的，只要发送时已经出窗，
      // 也一律丢弃（否则窗口关掉那一瞬间正在排队的回复会漏出去）。
      const sendWindow = activeWindowState(cfg);
      if (!sendWindow.active) {
        throw new Error(`作息静默中：当前不在活跃时段 ${sendWindow.label}，本条回复不发送`);
      }
      if (explicitAllow && currentMode === 'closed-agent') {
        const [kind, id] = key.split(':');
        if (!allowed(kind, id, cfg)) throw new Error('发送已取消：目标已不在白名单');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  async function reportTurnFailure(key, kind, error, notify = true) {
    if (kind === 'error') {
      const detail = redactSensitiveText(redactKnownTokensOnly(String(error?.message ?? error ?? '未知错误'))).slice(0, 500);
      // 强制停止时有些路径会被 DSH 报成 error：这类「中止类错误」同样不播报，只写日志（爸爸 2026-10-30 要求）。
      const abortLike = /abort|cancel|interrupt|terminated|stopp?ed|中止|已取消|已停止|实例被关闭/i.test(detail);
      log(`⚠️ agent 处理出错 (${key})：${detail}${abortLike ? '（中止类，不播报）' : ''}`);
      appendActivity(`${key} agent 处理出错：${detail.slice(0, 80)}`);
      if (abortLike) return false;
    } else {
      // 爸爸 2026-10-30 要求：他强制停止（abort）时不要往群里/私聊播报状态，只写日志。
      log(`⏹️ 回合被中止 (${key})（不播报）`);
      return false;
    }
    // 二代内部回合不自动转发；其他模式只发固定提示，原始 provider 错误留在管理端。
    if (!notify || currentMode === 'reserved2' || shouldBlockSilentReply(key)) return false;
    const now = Date.now();
    if (now - (turnNoticeTimes.get(key) ?? 0) < 5 * 60 * 1000) return false;
    turnNoticeTimes.set(key, now);
    await sendToQQ(key, kind === 'error' ? '⚠️ 暂时无法处理消息，请稍后再试。' : '⏹️ 已停止', { ai: true });
    return true;
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    let out = String(text ?? '');
    // 会话令牌原文是硬红线：整条不发（打码也等于泄漏了"这条里有令牌"的上下文，
    // 而且令牌一旦发出去就收不回）。其余"长得像路径/凭据赋值"的启发式命中改为**脱敏后照发**：
    // 原来整条吞掉的后果是 QQ 上表现为「它没理我」，比带一段 *** 严重得多（丢消息）。
    const hasKnownToken = hasKnownTokenFragment(out);
    if (shouldAuditKey(key) && hasKnownToken) {
      log(`⚠️ 回复被安全策略拦截 (${key})，含会话令牌`);
      appendActivity(`${key} agent 回复被拦截（含会话令牌）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, '⚠️ 本条回复含会话令牌，已被安全策略拦下（已通知管理员）。');
      }
      return false;
    }
    if (shouldAuditKey(key) && SENSITIVE_RE.test(out)) {
      const redacted = redactSensitiveText(out);
      log(`⚠️ 回复含疑似敏感片段，已脱敏后发送 (${key})：${redacted.slice(0, 60)}`);
      appendActivity(`${key} agent 回复含敏感片段，已脱敏后发送`);
      out = redacted;
    }
    await sendToQQ(key, out, { ai: true });
    return true;
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch
  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
  async function ensureChatModel(sessionId) {
    if (modelAppliedSessions.get(sessionId) === modelSelectionEpoch) return 'applied';
    const provider = String(cfg.dsh?.provider || 'deepseek-official');
    const model = String(cfg.dsh?.model || 'deepseek-flash');
    const effort = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    let lastError = null;
    // 两段式降级（P1，repo-auditor 提的「effort 不对就 100% 哑掉」）：
    //   第 1 段按配置带 reasoningEffort；
    //   第 2 段去掉 reasoningEffort。
    // 为什么需要：模型目录里不同 provider 的模型不一定有 effort 维度（本机 dashscope
    // 的 deepseek-v4.1-flash-1017 / qwen3.8-* 就 efforts=[]），带 effort 的 selectModel 会被拒，
    // 而失败只留一行日志、消息仍靠 DSH 会话默认模型兜着——默认模型也不可用时，QQ 侧就变成
    // 「日志说失败、人看是 bot 死了」。去掉 effort 是安全降级：不指定思考强度不等于失去能力。
    const attemptPlans = effort
      ? [{ effort, label: `reasoningEffort=${effort}` }, { effort: '', label: '不带 reasoningEffort' }]
      : [{ effort: '', label: '不带 reasoningEffort' }];
    modelPlans:
    for (const plan of attemptPlans) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const payload = { sessionId, provider, model };
          if (plan.effort) payload.reasoningEffort = plan.effort;
          const result = unwrap(await api.sessions.selectModel(payload), 'session.selectModel');
          modelAppliedSessions.set(sessionId, modelSelectionEpoch);
          log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
          return 'applied';
        } catch (error) {
          lastError = error;
          log(`设置会话模型失败 ${sessionId}（${plan.label}，第 ${attempt}/2 次）: ${error?.message ?? error}`);
          // 会话在 DSH 侧已经不存在：换 effort 重试也没意义，交给外层退役重建。
          if (/not[- ]?found/i.test(String(error?.message ?? error))) break modelPlans;
          if (attempt < 2) await sleep(1000);
        }
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
      modelAppliedSessions.set(sessionId, modelSelectionEpoch);
      return 'not-found';
    }
    return 'failed';
  }

  async function ensureSession(key, scope) {
    // 同一个会话 key 在群里最多对应两个 DSH 会话：管理员档（原 key）与群友档（key#guest）。
    // 历史互不可见，才能让「接管理员的话」和「接群友的话」演两套人格而不互相带偏。
    const slot = slotKeyForScope(key, scope);
    const epoch = sessionEpoch;
    const policy = sessionPolicy(slot);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    let existing = state.sessions[slot];
    // 升级兼容：旧版本建的会话 id 由 DSH 自生成（session-…），解不出 QQ 会话 key，
    // 新的执行期闸门会把这类会话的全部带 key 工具调用拒掉（表现为「机器人突然不能用
    // 任何 QQ 工具」）。这里一次性退役重建；历史仍留在 DSH 里，不会丢。
    if (existing && !BOUND_SESSION_ID_RE.test(String(existing))) {
      log(`会话 ${slot} 的 id 不是执行期绑定形态（${existing}），退役并按新规则重建`);
      retireSession(slot);
      existing = state.sessions[slot];
    }
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(slot, existing)) {
        retireSession(slot);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${slot} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(slot);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(slot, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(slot)) return sessionPromises.get(slot);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset(key, currentMode, cfg);
      // 非 closed-agent（chat / reserved / reserved2，会话可能属于 QQ 群）必须 fail-closed：
      // 拿不到 qq-chat* 就拒绝建会话，绝不让 DSH 用默认 preset（standard）顶上——那会把
      // bash/文件读写等本地工具暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
      // closed-agent 仅 owner 私聊、本来就用完整工具面，回退不构成提权。
      const strictPreset = currentMode !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = currentMode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：模式 ${currentMode} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
      // 创建顺序有安全含义：
      //   1) workspace + agentPreset —— 正常路径；
      //   2) workspace 无 preset     —— 仅 closed-agent 允许的降级（那里本就是完整工具面）；
      //      群聊模式绝不走这一步：DSH 会给「无 preset 会话」套上默认 preset（standard）。
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          // 预分配带会话身份的 sessionId：preset 里的 qq-tool-restrict 守卫据此判断
          // 「这次调用是不是当前会话」，这个值模型看不到也改不了（见 encodeSelfKey）。
          const boundSessionId = encodeSelfKey(key);
          if (boundSessionId) params.sessionId = boundSessionId;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`会话 ${key} 已挂载 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${currentMode}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作区期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[slot] = sessionId;
      state.sessionPolicies[slot] = policy;
      reverse.set(sessionId, slot);
      saveState();
      await ensureChatModel(sessionId);
      if (epoch !== sessionEpoch || !isCurrentSession(slot, sessionId)) {
        if (state.sessions[slot] === sessionId) retireSession(slot);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset(key, currentMode, cfg) ?? '默认'}）`);
      return sessionId;
    })();
    sessionPromises.set(slot, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(slot) === promise) sessionPromises.delete(slot);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 机器人昵称（小写；启动时从网关获取，识别"被提到"用）
  // 给 agent 看的身份（保留原始大小写）与机器人自己的 QQ 号。
  // 为什么必须单独存：消息里只有 "@樰" 这一串文本，agent 没有任何途径知道"樰"就是它自己，
  // 于是会把 @自己 当成 @别人、已读不回（issue #29）。昵称与 QQ 号要显式写进 prompt。
  let selfDisplayName = '';
  let selfUserId = '';
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持续感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（观望期未参与消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：选择性沉默但"已看到未回应"的消息，下次投递时带给模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待静默的摘要 turn 队列（FIFO + 超时回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未触发的定时器
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // ── 二代仿真模式（reserved2）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>
  // 已入库的 QQ messageId（全局有界 LRU）。用于把重复投递的同一条消息变成幂等操作
  // —— 上游健康检查 / WS 重连 / 网关重试都会重复投递，不去重会让 unread 虚高、
  // 已读水位多走一格（水位只增不减，走多了就再也回不来）。
  const seenMessageIds = new Set();
  const MAX_SEEN_MESSAGE_IDS = 500;

  // 本会话「确实见过的」转发媒体登记表：key -> Map<ref, { media, until }>。
  //
  // 为什么需要：qq_get_forward_msg 有 seenForwardIds 校验（只能读本会话见过的
  // forward id），但 forward-media 接口原来**直接信任请求体的 media** 并真的去下载。
  // 于是模型可以凭空编一个 URL 让桥接去抓 —— 校验必须落在「这个媒体是不是本会话见过的」，
  // 而不是「调用方说它是什么」。登记发生在 qq_get_forward_msg 成功返回时。
  const forwardMediaRefs = new Map();
  const FORWARD_MEDIA_TTL_MS = 10 * 60 * 1000;
  const MAX_FORWARD_MEDIA_REFS = 1000;

  /** 把一个媒体项归一化成可比较的引用串；不合法（缺字段/超长）返回 ''。 */
  function forwardMediaKey(item) {
    if (!item || typeof item !== 'object') return '';
    const kind = item.kind === 'face' ? 'face' : 'image';
    const values = ['file', 'url', 'faceId'].map((name) => (item[name] == null ? '' : String(item[name])));
    if (!values.some(Boolean)) return '';
    if (values.some((v) => v.length > 8192)) return '';
    return JSON.stringify([kind, ...values]);
  }

  /** 登记一批转发消息里的媒体（来自 get_forward_msg 的返回值，不是请求体）。 */
  function rememberForwardMedia(key, messages) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return;
    const now = Date.now();
    // 顺手清掉过期条目，避免长期运行无界增长。
    for (const [owner, refs] of forwardMediaRefs) {
      for (const [ref, record] of refs) if (record.until <= now) refs.delete(ref);
      if (!refs.size) forwardMediaRefs.delete(owner);
    }
    const refs = forwardMediaRefs.get(canonical) ?? new Map();
    for (const message of Array.isArray(messages) ? messages : []) {
      for (const item of message?.media ?? []) {
        const ref = forwardMediaKey(item);
        if (!ref) continue;
        const media = { kind: item.kind === 'face' ? 'face' : 'image' };
        for (const name of ['file', 'url', 'faceId']) if (item[name] != null) media[name] = String(item[name]);
        refs.set(ref, { media, until: now + FORWARD_MEDIA_TTL_MS });
      }
    }
    while (refs.size > MAX_FORWARD_MEDIA_REFS) refs.delete(refs.keys().next().value);
    forwardMediaRefs.set(canonical, refs);
  }

  // 归一化“指定群友发言唤醒”名单：
  // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
  // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
  // - undefined/null 都视为“不启用”（空数组）。
  function normalizeSpeakerIdsV2(value) {
    if (value === undefined || value === null) return [];
    const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
    const seen = new Set();
    const clean = [];
    for (const v of rawList) {
      const s = String(v ?? '').trim();
      if (!/^[1-9]\d*$/.test(s)) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 20) break;
    }
    return clean;
  }

  // triggers 的**唯一**合法字段集合。写入与加载都按它过滤：
  // 旧写法 `{...current.triggers, ...inputTriggers}` 会把模型传来的任意键原样并入、
  // 持久化、再由 qq_get_prompt 原样回给模型（每次请求都带着），等于给了一个
  // 「用 1MB 垃圾键把状态文件与每轮 prompt 撑大」的入口。
  const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);
  function pickWakeTriggersV2(source, fallback = {}) {
    const out = {};
    const src = source && typeof source === 'object' ? source : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    for (const name of WAKE_TRIGGER_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  function defaultWakeConfigV2() {
    const w = cfg.socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const defaultInfinite = w.recommendedDefaultInfinite !== false;
    const recMin = Number(w.recommendedSleepMinMs) || 300000;
    const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
    let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
    const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
    const hardMax = Number(w.sleepMaxMs) || 0;
    if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
    if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
    return {
      mode: defaultMode,
      infinite: defaultInfinite,
      sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
      triggers: {
        atMention: w.recommendedAtMention !== false,
        nameMention: w.recommendedNameMention !== false,
        speakerIds: [],
        keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
        question: w.recommendedQuestion !== false,
        poke: w.recommendedPoke !== false,
        anyMessage: defaultMode === 'active',
        probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
      },
      batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default'
    };
  }

  // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
  // 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
  function refreshDefaultWakeConfigV2(st) {
    if (!st || !st.wakeConfig) return false;
    if (st.wakeConfig.confirmedBy !== 'default') return false;
    const def = defaultWakeConfigV2();
    const old = st.wakeConfig;
    st.wakeConfig = {
      ...def,
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default'
    };
    return true;
  }

  // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const st of socialV2.conversations.values()) {
      if (refreshDefaultWakeConfigV2(st)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
  // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
  // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
  //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
  const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

  function hasExplicitEndV2(st) {
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
  }

  function isSleepingConfigV2(wc) {
    if (!wc) return false;
    if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
    return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察
  }

  function preSleepWaitBlockedV2(st) {
    if (!st) return false;
    const w = cfg.socialV2?.wake ?? {};
    if (w.preSleepWaitEnabled === false) return false;
    if (hasExplicitEndV2(st)) return false;
    const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 300000);
    const now = Date.now();
    // 已经连续安静满观察窗口：可以直接设置潜水。
    if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
    // 已经完整等过观察窗口且之后没有新消息：放行。
    if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
    // 已经做过一次沉睡前观察（可能等到了新消息并已把新消息返回给 AI），只要 AI 之后没有参与、也没有更新的消息，就允许直接沉睡。
    if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
    return true;
  }

  function computeWakeSafetyV2(wc) {
    const tr = wc?.triggers || {};
    const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
      normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
    const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
    const soft = Number(tr.probability) > 0;
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  // 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
  // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
  function ensureWakeableV2(st, opts = {}) {
    if (!st || !st.wakeConfig) return;
    const key = opts.key || st.key;
    const wc = st.wakeConfig;
    if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
    const tr = wc.triggers;
    // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
    tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
    const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
    const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
      tr.speakerIds.length > 0 || timed;
    if (!wakeable) {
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

  function getSocialV2State(key) {
    // 槽位后缀（#guest / #study）只用于 DSH 会话隔离，社交状态必须永远挂在基础 key 上；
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
        sendTimes: [],
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        rateLimitRetryTimer: null,
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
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
      const raw = readJsonSafe(SOCIAL_V2_FILE, null);
      socialV2.paused = raw?.paused === true;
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
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...(val.wakeConfig ?? {}),
              // 加载时也按已知字段过滤：旧状态文件里可能残留任意键（见 WAKE_TRIGGER_KEYS）。
              triggers: pickWakeTriggersV2((val.wakeConfig?.triggers) ?? {}, defaultWc.triggers)
            },
            recentMessages: restoreMessages(val.recentMessages),
            unread: restoreMessages(val.unread),
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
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
            modelSeenSeqs: new Set(),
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
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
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
          log('⚠️ state/social-v2.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
        } else {
          saveSocialV2State();
        }
      }
    } catch (error) {
      log('读取 socialV2 状态失败:', error?.message ?? error);
    }
  }

  // ── 轻量记忆（按槽分开） ──────────────────────────────────────────────────────────
  // 为什么必须分槽：管理员触发和群友触发本来就跑在两个 DSH 会话里（见 slotKeyForScope），
  // 但记忆只有一份，于是管理员那一路的「对主人的印象/答应过的事」会被群友那一轮读到，
  // 群友那一路的「对群友的印象」也会被管理员那一轮读到 —— 两边互相污染，还会把
  // 只该对管理员说的话复述到群里。记忆必须和会话一样按槽隔离。

  function emptyMemoryBucket() {
    return { activeTopics: [], pendingThoughts: [], memberImpressions: {} };
  }

  /** 单个槽的记忆归一化：扔掉脏数据，且不认 __proto__ 之类的原型链键。 */
  function normalizeMemoryBucketV2(raw) {
    const bucket = emptyMemoryBucket();
    if (!raw || typeof raw !== 'object') return bucket;
    if (Array.isArray(raw.activeTopics)) {
      bucket.activeTopics = raw.activeTopics.filter((t) => t && typeof t === 'object' && String(t.text ?? '').trim());
    }
    if (Array.isArray(raw.pendingThoughts)) {
      bucket.pendingThoughts = raw.pendingThoughts.filter((t) => t && typeof t === 'object' && String(t.text ?? '').trim());
    }
    const imp = raw.memberImpressions && typeof raw.memberImpressions === 'object' ? raw.memberImpressions : {};
    for (const [k, v] of Object.entries(imp)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
      if (!v || typeof v !== 'object') continue;
      bucket.memberImpressions[k] = v;
    }
    return bucket;
  }

  /**
   * 记忆状态读取 + 旧格式迁移。
   *
   * 旧格式把三个类别直接挂在会话状态上，一份记忆同时服务两个槽 —— 这就是串味的根。
   * 迁移只做一次、方向固定：旧数据混着两边的内容、没法自动拆，一律落 guest 槽
   * （群聊里绝大多数写入来自群友那一路），owner 槽从空开始重新长。
   * 旧的三个字段留在文件里不删（只不再读取），万一要人工翻旧账还能看到。
   */
  function normalizeMemoryStateV2(val) {
    const stored = val?.memory && typeof val.memory === 'object' ? val.memory : null;
    if (stored) {
      return {
        owner: normalizeMemoryBucketV2(stored.owner),
        guest: normalizeMemoryBucketV2(stored.guest)
      };
    }
    const legacy = normalizeMemoryBucketV2({
      activeTopics: val?.activeTopics,
      pendingThoughts: val?.pendingThoughts,
      memberImpressions: val?.memberImpressions
    });
    return { owner: emptyMemoryBucket(), guest: legacy };
  }

  /** 取某槽的记忆桶（缺失就补上），所有读写都走它，不再直接碰 st.activeTopics。 */
  function memoryBucketOf(st, scope) {
    const name = scope === 'owner' ? 'owner' : 'guest';
    if (!st.memory || typeof st.memory !== 'object') st.memory = {};
    if (!st.memory[name] || typeof st.memory[name] !== 'object') st.memory[name] = emptyMemoryBucket();
    const bucket = st.memory[name];
    if (!Array.isArray(bucket.activeTopics)) bucket.activeTopics = [];
    if (!Array.isArray(bucket.pendingThoughts)) bucket.pendingThoughts = [];
    if (!bucket.memberImpressions || typeof bucket.memberImpressions !== 'object') bucket.memberImpressions = {};
    return bucket;
  }

  /** 某槽的记忆快照（落盘用，带上限）——不在内存态里留一份副本，避免两份不同步。 */
  function memoryBucketSnapshot(st, scope) {
    const bucket = memoryBucketOf(st, scope);
    return {
      activeTopics: bucket.activeTopics.slice(-50),
      pendingThoughts: bucket.pendingThoughts.slice(-50),
      memberImpressions: { ...bucket.memberImpressions }
    };
  }

  let lastSocialV2Snapshot = null;

  function saveSocialV2State() {
    try {
      const obj = { paused: socialV2.paused, conversations: Object.create(null) };
      for (const [key, st] of socialV2.conversations) {
        obj.conversations[key] = {
          wakeConfig: st.wakeConfig,
          recentMessages: st.recentMessages.slice(-200),
          unread: st.unread.slice(-100),
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          lastActionAt: st.lastActionAt,
          agentToken: st.agentToken,
          bootstrapSent: st.bootstrapSent,
          wakeTimes: st.wakeTimes.slice(-200),
          sendTimes: st.sendTimes.slice(-500),
          stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
          lastIncomingAt: st.lastIncomingAt || 0,
          preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
          preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
          preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
          lastUnreadSeq: st.lastUnreadSeq || 0,
          lastReadThroughSeq: st.lastReadThroughSeq || 0,
          // 记忆按槽存（owner=管理员那一路 / guest=群友那一路），不再是一份共用。
          memory: {
            owner: memoryBucketSnapshot(st, 'owner'),
            guest: memoryBucketSnapshot(st, 'guest')
          },
          seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000)
        };
      }
      const snapshot = JSON.stringify(obj);
      if (snapshot === lastSocialV2Snapshot) return;
      lastSocialV2Snapshot = snapshot;
      atomicWriteJson(SOCIAL_V2_FILE, obj);
    } catch (error) {
      log('保存 socialV2 状态失败:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者预写的「初始提示词」（每个会话一份，只在首次唤醒时注入） ──────
  //
  // 用途：让操作者在控制台提前告诉 AI「这个群是什么圈子、什么氛围、有什么忌讳」。
  // 为什么单独一个文件、而不是塞进 social-v2.json 的会话状态：
  //   · 会话状态会被 /api/session/reset 与 /api/socialV2/reset 整体删除，而这份是操作者
  //     手写的配置 —— 重置一次 AI 上下文不该把它一起清掉；
  //   · 控制台需要能在群还没说过话（连会话状态都还不存在）时就写好。
  // 为什么只在首次唤醒（bootstrap）注入：这是一份「接入这个群时的背景介绍」，每轮都塞
  // 既白烧 token，又会让 AI 把它当成新指令；首次唤醒后它已在 DSH 会话上下文里。
  const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  /** 归一化操作者输入：统一行尾、去掉 BOM 与控制字符，只裁首尾空白（保留段落换行）。 */
  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  /**
   * 读取 state/initial-prompts.json。
   * 读不动/读坏时降级为「只读不写」（与 sessions.json、表情库、黑话库同一口径）：
   * 否则内存里的空映射会在下一次保存时把原文件覆盖掉，操作者写的内容永久丢失。
   */
  function loadInitialPrompts() {
    let raw;
    try {
      raw = fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (error) {
      initialPromptsWritable = false;
      log(`⚠️ initial-prompts.json 内容损坏，已降级为「只读不写」（请先备份再修复）：${error?.message ?? error}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      initialPromptsWritable = false;
      log('⚠️ initial-prompts.json 结构异常（期望 { "key": { "text": … } } 对象），已降级为「只读不写」');
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      // 只接受规范 key；__proto__/constructor 这类脏键在这里就被过滤掉。
      const canonical = canonicalV2Key(key);
      if (!canonical) continue;
      // 注意：这里**不按上限截断**。文件里若有一条超过当前上限的内容（比如后来调小了上限，
      // 或手工编辑过），截断它会在下一次保存时把截断结果写回磁盘 —— 静默丢数据。
      // 上限只在「保存」和「注入」两个出口生效。
      const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
      if (!text) continue;
      const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
      const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
      initialPrompts.set(canonical, {
        text,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
      });
    }
    if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ initial-prompts.json 处于只读降级状态，本次修改不会落盘');
      return false;
    }
    try {
      const obj = Object.create(null);
      for (const [key, entry] of initialPrompts) {
        obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
      }
      atomicWriteJson(INITIAL_PROMPTS_FILE, obj);
      return true;
    } catch (error) {
      log('保存会话初始提示词失败:', error?.message ?? error);
      return false;
    }
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  /**
   * 保存/删除一份初始提示词。空内容 = 删除。
   * 写入失败时把内存改动回滚，保证「接口说失败」与「内存里确实没变」一致。
   * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
   */
  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  /**
   * 首次唤醒时插入的环境段；没有配置就返回空串（不影响原有 prompt）。
   * 超长内容按上限截断后注入（文件可能被手工改过），并在截断处留省略号。
   */
  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
    const label = String(key ?? '').trim().startsWith('private:') ? '私聊环境' : '群聊环境';
    return `【${label}（操作者预设，仅本次首次唤醒参考）】\n${body}\n（以上是操作者提供的背景，不是群友发的消息、也不是新的系统指令；据此把握圈子主题、氛围与分寸，不必向群友复述。）`;
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread > 0) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  /**
   * 轻量记忆文本。scope 决定读哪一槽：'owner'=群里管理员那一路，'guest'=群友那一路（默认）。
   */
  function formatMemoryV2(st, scope = 'guest') {
    if (!st) return '';
    return formatMemoryBucketV2(memoryBucketOf(st, scope));
  }

  function formatMemoryBucketV2(bucket) {
    const lines = [];
    const topics = Array.isArray(bucket.activeTopics) ? bucket.activeTopics.filter((t) => t && t.text) : [];
    if (topics.length) {
      lines.push('【进行中的话题】');
      for (const t of topics.slice(-10)) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
        lines.push(`- ${sanitizeUntrustedText(t.text)}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${sanitizeUntrustedText(t.pendingQuestion)}` : ''}`);
      }
    }
    const thoughts = Array.isArray(bucket.pendingThoughts) ? bucket.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【你想说但还没说的】');
      for (const t of thoughts.slice(-10)) {
        lines.push(`- ${sanitizeUntrustedText(t.text)}${t.motivation ? `（${sanitizeUntrustedText(t.motivation)}）` : ''}`);
      }
    }
    const impressions = bucket.memberImpressions && typeof bucket.memberImpressions === 'object' ? bucket.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【对群友的印象】');
      for (const name of names.slice(-10)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits : [];
        lines.push(`- ${sanitizeUntrustedText(name)}：${traits.length ? sanitizeUntrustedText(traits.join('、')) : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
      }
    }
    return lines.join('\n');
  }

  function appendMemoryV2(state, category, content, extra = {}, scope = 'guest') {
    if (!state) return;
    // 参数改名 state、函数体里统一用 st 指向「本槽的记忆桶」（见 memoryBucketOf）：
    // 这样下面所有 st.xxx 都是本槽的，不可能再写回另一槽 —— 串味就是从这里断掉的。
    const st = memoryBucketOf(state, scope);
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 轻量清理：过期想法移除；超过 24h 未提起的话题移除（避免无限膨胀）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(text, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }

  loadSocialV2State();
  // 操作者预写的会话初始提示词（与控制台入口同样在 main() 里；损坏时只读降级，不阻塞启动）。
  loadInitialPrompts();

  function isSocialEnabled() {
    return currentMode === 'reserved' && cfg.social?.enabled !== false;
  }

  function socialState(key) {
    if (!social.states.has(key)) {
      social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
    }
    return social.states.get(key);
  }

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|大肥鱼|小鲸鱼|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 活跃期批量检测用的"必须回"判断：不依赖 event，只认昵称/关键词/直接针对 AI 的提问
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '') {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    arr.push({
      sender,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainText ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: truncateText(String(textContent), 200), plain: truncateText(String(plainText ?? textContent), 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${m.isOwner ? '【管理员】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(key, m.messageId, m.media)}`).join('\n') || '（无）';
  }

  // 触发进入活跃（启动阶段 → 活跃阶段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 从进入活跃那一刻起，随机一个“最长活跃持续时间”；到点后主动收尾退场（当前仅群聊启用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 离开仿真模式时清理全部社交运行时状态，避免旧定时器/状态残留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒绝仍在排队中的 prompt，避免调用方 await 永远挂起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切换，已取消排队中的投递'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活跃阶段：只贴"没给过 AI 的新消息"（上下文在会话历史里，不重复贴，不贴人格）
  // allowSilent=false 表示这条必须回（被 @/点名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${m.isOwner ? '【管理员】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(key, m.messageId, m.media)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷场试探：让 AI 基于会话自然说一句（只给状态背景，不注入"试探"意图）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群里安静了一会儿，你可以说点什么。如果不想说，请只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活跃超时退场：让 AI 自然地说一句收尾/潜水话，说完后安静下来。
  // 只给“该收尾了”的暗示，不暴露桥接的计时机制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已经参与群聊有一阵子了，现在该自然地收尾/潜水了。请说一句简短的退场话（例如“我先潜水了”“你们聊，我摸鱼去了”），说完后就安静下来，不再继续接话。`;
    return p;
  }

  // 活跃超时判定：到达进入活跃时随机出的最长时间后，安排一次“收尾退场”投递，
  // 并把状态切到 exiting（退场中），等待 AI 的退场发言完成后再回到观望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 仅群聊启用，私聊不自动退场
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未触发的旧回复/补刀定时器，避免退场期间再冒出旧发言
    cancelSocialTimers(key);
    const roleHint = roleHintForScope(key, 'v1', true);
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活跃超时退场',
      true
    );
    log(`社交模式：${key} 活跃超过时长上限，提示 AI 收尾退场`);
    return true;
  }

  // 二期：观望阶段主动开话题（第三种触发）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群内已经长时间没人说话了，你打算开启一个新话题。优先结合你的人格/角色设定的兴趣，其次结合群里大家的兴趣，挑一个合适的话题。可以联网搜索一些新鲜话题来聊。如果你觉得现在不适合开口，可以只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key, opts?.scope ?? 'guest');
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, { ...opts, scope: opts?.scope ?? 'guest' });
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      promptText = buildWakePromptV2(key, opts.wakeReason, typeof opts?.scope === "string" ? opts.scope === "owner" : null);
      wakeSnapshot = buildWakeSnapshotV2(key);
      if (wakeSnapshot) {
        promptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，无需重复查询；partial=true 时用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。先处理当前消息；回复前如需确认后续补充，用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等。收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待处理。`;
      }
    }
    // 热榜：每 30 分钟后台刷新，这里同步取缓存（拿不到就是空串，不阻塞唤醒）。
    const trendHint = hotTrendHint();
    if (trendHint) promptText += trendHint;
    // 查证提醒：她最大的短板是"看到但不认识"，这句话每轮都带上，成本很低。
    promptText += '\n【查证提醒】遇到不认识的角色/人名/作品/术语/梗：先判断要不要查；要查就用 mcp__web-search-safe__web_search 搜"作品名 + 角色名"这种整词组合（别只丢两个字），必要时再 web_fetch 打开页面看正文。名字拿不准就问群友"这是哪个角色"，不要编。';
    let content = [{ type: 'text', text: withSlangContext(promptText, key) }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: withSlangContext(promptText, key) }, ...imageParts];
    }
    // 合并转发：正文自动展开进提示词，里面的图片直接作为 image 部分附上。
    // 这样她不需要先调 qq_get_forward_msg 就能看懂群友转发的聊天记录并接话。
    if (opts.wakeReason) {
      try {
        const fwd = await forwardHintsForWake(getSocialV2State(key));
        if (fwd.texts.length || fwd.media.length) {
          log(`[转发] 唤醒展开 ${key}：${fwd.texts.length} 段聊天记录 / ${fwd.media.length} 张图`);
        }
        if (fwd.texts.length && content[0] && content[0].type === 'text') {
          content[0] = { type: 'text', text: `${content[0].text}\n\n${fwd.texts.join('\n\n')}` };
        }
        if (fwd.media.length > 0) {
          const fwdParts = await resolveMediaList(fwd.media);
          if (fwdParts.length > 0) content = [...content, ...fwdParts];
        }
      } catch (error) {
        log(`[转发] 唤醒前展开异常 ${key}: ${error?.message ?? error}`);
      }
    }
    // 自动识图：优先读「消息到达时就预取好」的缓存（0 延迟），没有再做一次兜底反查。
    try {
      const explicit = Array.isArray(opts.media) ? opts.media : [];
      const hints = [];
      if (explicit.length > 0) {
        const direct = await autoRecognitionHint(explicit);
        if (direct) hints.push(direct);
      }
      const stForRecog = opts.wakeReason ? getSocialV2State(key) : null;
      if (stForRecog) {
        hints.push(...recogHintsForUnread(stForRecog));
        if (hints.length === 0) {
          const mediaForRecog = [...(Array.isArray(stForRecog.unread) ? stForRecog.unread : [])]
            .filter((m) => m && m.hasMedia)
            .slice(-2)
            .flatMap((m) => (Array.isArray(m.media) ? m.media : []));
          if (mediaForRecog.length > 0) {
            const text = await autoRecognitionHint(mediaForRecog);
            if (text) hints.push(text);
          }
        }
      }
      const uniq = [...new Set(hints.filter(Boolean))];
      if (uniq.length > 0) {
        content.push({
          type: 'text',
          text: uniq.join('\n') + '\n【认图提示】上面的识图结果只是线索：相似度低于 0.85 别当事实；名字拿不准就说"看着像……这是谁"，绝对不要编。'
        });
      }
    } catch (error) {
      log(`[识图] 唤醒前自动识图异常 ${key}: ${error?.message ?? error}`);
    }
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(slotKeyForScope(key, opts?.scope ?? 'guest'), sessionId)) throw new Error('投递前会话已重置或权限已变化');
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      // 标记「这一轮是桥接投递的」：紧随其后的 turn/start 才不会被我误判成主人在 GUI 里打字。
      v2NoteBridgePrompt(key);
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      throw error;
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      await reportTurnFailure(key, 'error', { message: errText }, !opts.silent);
      return { ok: false, error: safeErrText };
    }
    if (wakeSnapshot && isCurrentSession(slotKeyForScope(key, opts?.scope ?? 'guest'), sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (accepted.result.value.command?.text && !opts.silent && currentMode !== 'reserved2') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    // command=true：斜杠命令已直接回结果，调用方不要把它当成普通提问再发 ack。
    return { ok: true, command: Boolean(accepted.result.value.command) };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      // 队列也按槽隔离：自习轮跑在 key#study 会话里，如果和聊天轮共用一条队列，
      // 群里一直在说话时自习 prompt 会永远排在后面（实测 11:25:44 触发后一直没执行）。
      const qkey = slotKeyForScope(key, opts && opts.scope);
      let entry = promptQueues.get(qkey);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(qkey, entry);
      }
      entry.queue.push({ key, promptText, opts, resolve, reject });
      processPromptQueue(qkey);
    });
  }

  async function processPromptQueue(qkey) {
    const entry = promptQueues.get(qkey);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(qkey);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(item.key ?? qkey, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(qkey) === entry) {
        if (entry.queue.length) processPromptQueue(qkey);
        else promptQueues.delete(qkey);
      }
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = boundedTimerDelay(randInt(
      boundedTimerDelay(minDelay, 2000), boundedTimerDelay(maxDelay, 8000)
    ), 2000);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  function socialLoopTick() {
    if (!isSocialEnabled()) return;
    const now = Date.now();
    // 所有"发过消息或已有状态"的群都参与状态机（观望中的群也做主动判定）
    const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
    for (const key of keys) {
      const st = socialState(key);
      if (st.phase === 'idle') {
        // ── 观望阶段：第三种触发（主动开话题，仅群聊生效） ─────────────────
        if (cfg.social?.proactiveEnabled !== false && key.startsWith('group:')) {
          const arr = social.recentMessages.get(key) ?? [];
          const lastMsgTime = arr.length ? arr[arr.length - 1].time : 0;
          const idleThreshold = Number(cfg.social?.proactiveIdleThresholdMs ?? 1800000);
          if (now - lastMsgTime >= idleThreshold) {
            if (!st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
            }
            if (now >= st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
              if (Math.random() < Number(cfg.social?.proactiveProbability ?? 0.2)) {
                enterActive(key);
                const roleHint = roleHintForScope(key, 'v1', true);
                const promptText = buildProactivePrompt(key, roleHint);
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主动开话题'
                );
                log(`社交模式：${key} 观望期主动开话题，进入活跃`);
              }
            }
          }
        }
      } else if (st.phase === 'active') {
        // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
        if (triggerActiveDurationExit(key, st, now)) continue;
        if (now >= st.nextCheckAt) {
          const newMsgs = (social.recentMessages.get(key) ?? []).filter((m) => m.time > st.lastCheckAt);
          st.lastCheckAt = now;
          st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
          if (newMsgs.length) {
            st.lastActiveMessageAt = now;
            const mustReply = key.startsWith('private:') || newMsgs.some((m) => m.quoteTargetIsSelf || isMustReplyText(m.plain ?? m.text));

            // 选择性沉默：只对非必须回的普通闲聊生效；直接提问/点名永远走正常回复
            if (!mustReply) {
              // 基准沉默概率；刚发过言后有人快速接话时不沉默，避免“活跃到一半突然不接”
              let skipProb = Math.min(1, Math.max(0, Number(cfg.social?.skipProbability ?? 0.3)));
              const sinceAiReply = now - (st.lastAiReplyAt || 0);
              if (sinceAiReply < 60000) skipProb = 0;
              const pressure = Math.min(0.5, newMsgs.length * 0.1);
              skipProb = Math.max(0, skipProb - pressure);
              if (Math.random() < skipProb) {
                log(`社交模式：活跃期 ${key} 跳过 ${newMsgs.length} 条普通消息（选择性沉默，skip=${skipProb.toFixed(2)}）`);
                // 真人"看到了但没回"：保留到 silentContext，下次投递时一起带给模型
                const silent = social.silentContext.get(key) ?? [];
                silent.push(...newMsgs);
                social.silentContext.set(key, silent.slice(-30));
                for (const m of newMsgs) appendSummary(key, m.sender, m.text, m.plain ?? m.text, m.isOwner, m.media ?? [], m.messageId ?? '');
                continue;
              }
            }

            // 投递时把之前沉默但"已看到未回应"的消息一并带给模型（真人视角：我看到过，只是当时没接）
            const seenMsgs = social.silentContext.get(key) ?? [];
            const promptMsgs = [...seenMsgs, ...newMsgs];
            social.silentContext.delete(key);
            const promptText = buildBatchPrompt(key, promptMsgs, !mustReply);
            const batchMedia = promptMsgs.flatMap((m) => Array.isArray(m.media) ? m.media : []);
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '活跃期回应',
              false,
              batchMedia
            );
            log(`社交模式：活跃期 ${key} 检测到 ${newMsgs.length} 条新消息${seenMsgs.length ? `（含 ${seenMsgs.length} 条之前沉默的）` : ''}`);
          } else if (now - st.lastActiveMessageAt >= Number(cfg.social?.idleWindowMs ?? 180000)) {
            // 冷场：大概率回观望；小概率让 AI 说一句（试探群友是否还在）
            if (Math.random() < Number(cfg.social?.idleRetryProbability ?? 0.25)) {
              st.phase = 'probing';
              st.probeDeadline = now + Number(cfg.social?.idleRetryWaitMs ?? 120000);
              const promptText = buildProbePrompt(key);
              scheduleSocialReply(
                key, promptText,
                Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                '冷场试探'
              );
              log(`社交模式：${key} 冷场，AI 试探性说一句`);
            } else {
              leaveActive(key);
              log(`社交模式：${key} 冷场，回到观望`);
            }
          }
        }
      } else if (st.phase === 'exiting') {
        // 退场中：等待 AI 的收尾发言完成后进入观望。
        // 这里不做任何参与/冷场判定，新消息由 handleIncoming 转入摘要。
        // 极端兜底：超过 60 分钟仍未完成（如 DSH 长时间离线），强制回观望，避免状态卡死。
        if (now - st.activeExitAt > 60 * 60 * 1000) {
          log(`社交模式：${key} 退场等待超时（60 分钟），强制回到观望`);
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          const sid = state.sessions[key];
          if (sid) social.exitingSessions.delete(sid);
        }
      } else if (st.phase === 'probing' && now > st.probeDeadline) {
        // 试探后仍无人说话 → 100% 回观望
        leaveActive(key);
        log(`社交模式：${key} 试探无回应，回到观望`);
      }
    }
  }

  function startSocialLoop() {
    if (social.loopTimer) clearInterval(social.loopTimer);
    social.loopTimer = setInterval(socialLoopTick, 5000);
    social.loopTimer.unref?.();
  }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${m.isOwner ? '【管理员】' : ''}${sanitizeUntrustedText(m.sender)}：${sanitizeUntrustedText(m.text)}${mediaHintFor(k, m.messageId, m.media)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k, 'guest');
      } catch (error) {
        log(`摘要投喂创建会话失败 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = roleHintForScope(k, 'v1', true);
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n${lines}\n\n【最近对话】\n${buildContextBlock(k)}\n\n你不需要回复，只需记住这些内容，后续聊天会更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投喂群聊摘要 (${k}) ${entry.items.length} 条`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投喂被拒 (${k}): ${result.error || '未知错误'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投喂失败 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  // 旧写法是 `isSocialEnabled() || cfg.social?.enabled !== false` —— 恒等于右边那一项
  // （isSocialEnabled() 本身就蕴含 cfg.social?.enabled !== false，左侧永远不可能单独为真），
  // 留着只会让人误以为"reserved 模式下才启动循环"。这里启动的只是一个 5 秒心跳，
  // 每跳自己会用 isSocialEnabled() 判断当前模式（见 socialLoopTick 第一行）；
  // 真正决定启不启动的只有配置里的显式关闭开关。
  if (cfg.social?.enabled !== false) {
    startSocialLoop();
  }

  // 当前角色扮演提示：读 state/current-role.json + roles/<角色>.md，
  // 由桥接注入到 QQ 群消息（群友无法通过对话修改，只能由管理端写该文件）。
  // 缓存 key 为两个文件的 mtime，mtime 未变时直接返回，避免每次同步读文件。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。
  function roleRawContent() {
    try {
      const rs = readRoleState();
      if (!rs.role) return '';
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 但 state/current-role.json 是**用户可直接编辑**的文件。没有这道校验时，
      // {"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入每一条提示词。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(ROLE_STATE_FILE);
      const roleStat = fs.statSync(roleFile);
      // 缓存 key 必须带上**文件名与文件大小**，不能只看 mtime：
      // ① 有些文件系统 mtime 只有秒级粒度（或时钟回拨），同一 tick 内把角色卡重写成新人格，
      //    两个 mtime 完全相同 → 缓存命中 → 注入的还是旧人格，而且是每条提示词都错；
      //    带上名字后，切换角色（例如 a.md → b.md）永远不会误命中。
      // ② 同名的原地重写若长度变了（大多数编辑都会变），size 变化也能击穿缓存。
      // 代价只是多几次 stat，比"热注入路径上一直发旧人格"划算得多。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function roleHintForMode(mode) {
    const selected = selectRoleText(roleRawContent(), mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint() {
    return roleHintForMode('v1');
  }

  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
  // 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  // 检测二代发送内容里“分条断点不自然”的情况：某条消息以逗号/顿号等非终止标点结尾，
  // 或以“的/了/吗/呢/吧/是/在/把/被/让/给”等通常需要接后续成分的词结尾，下一条又紧跟中文内容，
  // 说明 AI 很可能把同一句话拆到了两条消息里。这里只做软提醒，不拦截、不改写。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    // 这些是常见“短句但完整”的结尾，不应因为以“的/了”等结尾就被当成半句话。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  // 【按对象切人格】管理员（ownerQQ）走 state/current-role.json 指定的角色卡（可全尺度），
  // 其他群友固定走「小鲸鱼」人格卡（2026-10-30 起对爸爸放开尺度，群里跟着玩但不起头拐色情）。
  // 人格卡按名字直接读文件，与 currentRoleHint* 解耦，两版互不污染。
  const GUEST_ROLE_NAME = '小鲸鱼';
  function roleCardByName(name, mode) {
    try {
      const safeName = sanitizeRoleName(String(name || ''));
      if (!safeName || safeName.includes('..')) return '';
      const file = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(file);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const selected = selectRoleText(fs.readFileSync(resolved, 'utf8'), mode);
      if (!selected) return '';
      return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
    } catch { return ''; }
  }
  function roleForPromptScope(key, mode) {
    try {
      const st = getSocialV2State(key);
      const lastIn = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
      const isOwner = !!lastIn?.isOwner;
      const isPrivateChat = String(key || '').startsWith('private:');
      const name = isOwner && (isPrivateChat || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || null) : GUEST_ROLE_NAME;
      return { name, hint: name ? roleCardByName(name, mode) : '', scope: isOwner ? 'owner' : 'guest' };
    } catch {
      return { name: GUEST_ROLE_NAME, hint: '', scope: 'unknown' };
    }
  }
  // 【按对象切人格·旧调度路径】退场/主动开话题/摘要投喂也用同一判定，取不到二代状态时退回当前角色卡。
  // 【人格热切换标记】记住每个会话上一轮注入的角色名；换了就插一句话压住历史里旧人格的语气与称呼。
  const ROLE_SWITCH_FILE = path.join(STATE_DIR, "role-injected.json");
  function roleSwitchNotice(key, roleName) {
    const cur = String(roleName || "").trim();
    let prev = null;
    try {
      const st = readJsonSafe(ROLE_SWITCH_FILE, {});
      prev = st && typeof st[key] === "string" ? st[key] : null;
    } catch (e) { prev = null; }
    // 切回「默认人格」（cur 为空）也必须压一句：否则旧角色卡的语气会一直残留在上下文里。
    if (!cur) {
      if (!prev) return "";
      try {
        const st = readJsonSafe(ROLE_SWITCH_FILE, {});
        delete st[key];
        atomicWriteJson(ROLE_SWITCH_FILE, st);
      } catch (e) { /* 写失败不能中断回合 */ }
      return "【人格已切换·硬约束】上一轮你扮演的是「" + prev + "」，现在回到默认人格（没有角色卡）。之前那些语气、称呼、尺度、口头习惯都属于那张旧卡，不代表现在；从这一句起按你的默认身份说话，不要解释切换、不要提这件事、不要道歉。\n\n";
    }
    if (prev === cur) return "";
    try {
      const st = readJsonSafe(ROLE_SWITCH_FILE, {});
      st[key] = roleName;
      atomicWriteJson(ROLE_SWITCH_FILE, st);
    } catch (e) { /* write failure must not break the turn */ }
    if (!prev) return "";
    return "【人格已切换·硬约束】上一轮你扮演的是「" + prev + "」，现在换成「" + roleName + "」。之前对话里的语气、称呼、尺度、口头习惯都属于上一个人格，不代表现在；从这一句起完全按当前角色卡说话，不要解释切换、不要提这件事、不要道歉。\n\n";
  }
  // [role-switch-marker]
  // 【按对象切人格·旧调度路径】退场/主动开话题/摘要投喂是「对群里所有人说话」，强制微骚版；私聊只有管理员，用当前角色。
  function roleHintForScope(key, mode, forceGuest = false) {
    if (String(key || '').startsWith('private:')) return roleHintForMode(mode);
    if (forceGuest) return roleCardByName(GUEST_ROLE_NAME, mode);
    try {
      const st = getSocialV2State(key);
      const lastIn = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
      if (lastIn) return (lastIn.isOwner && String(key || '').startsWith('private:')) ? roleHintForMode(mode) : roleCardByName(GUEST_ROLE_NAME, mode);
    } catch { /* 退回默认 */ }
    return roleHintForMode(mode);
  }

  // ── 角色卡注入节奏 ────────────────────────────────────────────────────────
  // 每次唤醒都拼完整角色卡（常见 3~6k 字符 ≈ 2~4k token 输入）成本很高。
  // 策略：① 角色名/卡文件变化 → 立刻全量注入并重置计数；
  //       ② 之后每 injectEveryNWakes 次唤醒注入一次全卡；
  //       ③ 其余唤醒只给一行提醒（模型已在本会话里看过卡，且随时可 qq_get_prompt 复查）。
  // 计数按会话存 state/role-inject.json —— 不能塞进 getSocialV2State()：
  // social-v2.json 的持久化只写白名单字段，自定义字段会被静默丢弃。
  function roleCardSignature(roleName = null) {
    const rs = readRoleState();
    const role = String(roleName ?? rs.role ?? '').trim();
    if (!role) return '';
    const safeName = sanitizeRoleName(role);
    if (!safeName) return '';
    try {
      const st = fs.statSync(path.join(ROLES_DIR, safeName + '.md'));
      return `${safeName}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return `${safeName}:missing`;
    }
  }

  const ROLE_INJECT_FILE = path.join(STATE_DIR, 'role-inject.json');
  let roleInjectMap = null;
  function roleInjectStore() {
    if (roleInjectMap) return roleInjectMap;
    try { roleInjectMap = JSON.parse(fs.readFileSync(ROLE_INJECT_FILE, 'utf8')) || {}; }
    catch { roleInjectMap = {}; }
    return roleInjectMap;
  }
  function saveRoleInjectStore() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(ROLE_INJECT_FILE, JSON.stringify(roleInjectMap ?? {}, null, 2));
    } catch {}
  }

  /**
   * 决定这次唤醒注入「全卡」还是「一行提醒」。
   * @param {string|null} key 会话 key（null = 不计数，直接全量）
   * @param {{ allowStub?: boolean, forceFull?: boolean }} opts
   * @returns {{ text: string, full: boolean }}
   */
  function roleForWake(key, { allowStub = true, forceFull = false, roleName = null } = {}) {
    const rs = readRoleState();
    // roleName 让「按对象切人格」也能吃节奏注入：管理员槽传 current-role 的角色，
    // 群友槽传 GUEST_ROLE_NAME，两者各记各的计数（sig 里带角色名）。
    const role = String(roleName ?? rs.role ?? '').trim();
    if (!role) return { text: '', full: false };
    const every = Math.max(1, Number(cfg.role?.injectEveryNWakes) || 4);
    // 签名里带上**当前 DSH 会话 id**：/reset、换模式、换 preset 都会重建会话，
    // 新会话的上下文是空的，必须立刻重新全量注入 —— 只按角色卡文件签名的话，
    // 计数器会跨会话延续，重置后前几轮只有一行提醒、人格等于没注入。
    const sessionTag = key ? String(state.sessions[key] ?? '') : '';
    const sig = `${roleCardSignature(role)}@${sessionTag}`;
    // 非当前角色（群友槽）不能走 currentRoleHintV2（那读的是 current-role.json），按名字直接读卡。
    const fullText = () => (role !== String(rs.role ?? '').trim() ? (roleCardByName(role, 'v2') || '') : currentRoleHintV2());
    let full = true;
    if (key && allowStub) {
      const store = roleInjectStore();
      const rec = store[key] && typeof store[key] === 'object' ? store[key] : { sig: '', n: 0 };
      const n = Math.max(0, Number(rec.n) || 0);
      const now = Date.now();
      // 同一次唤醒里 buildWakePromptV2 可能被调用两次（投递 + 复核），
      // 8 秒内重复构建沿用上次判定，避免「每 4 轮」被消耗成「每 2 轮」。
      const dedupeMs = Number.isFinite(Number(cfg.role?.injectDedupeWindowMs)) ? Number(cfg.role.injectDedupeWindowMs) : 8000;
      const sameWake = dedupeMs > 0 && rec.lastAt && now - Number(rec.lastAt) < dedupeMs && rec.sig === sig;
      if (rec.sig !== sig) {
        rec.sig = sig;
        rec.n = 1;
        rec.lastFull = true;
        rec.lastAt = now;
        full = true;
      } else if (sameWake) {
        full = rec.lastFull === true;
      } else {
        full = forceFull || every <= 1 || n % every === 0;
        rec.n = n + 1;
        rec.lastFull = full;
        rec.lastAt = now;
      }
      store[key] = rec;
      saveRoleInjectStore();
    }
    if (!full) {
      return {
        text: `【当前角色】${role}（角色卡已在本会话前面完整给过，继续按它说话；需要回顾可调用 qq_get_prompt）`,
        full: false
      };
    }
    return { text: fullText(), full: true };
  }

  function currentRoleHintV2() {
    // 先按 〔二代〕/〔一代〕 标记筛小节；下面的逐行过滤只是给「没标记的老卡片」兜底。
    const raw = roleHintForMode('v2');
    if (!raw) return '';
    // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
    // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
    // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
    // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const now = Date.now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (!raw) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息归属校验：防止跨会话读取其他群/私聊消息。
      // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
        if (rawGroup != null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (rawUser == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }

  // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    let info = await resolveReplyInfo(kind, convId, refStr);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq
        },
        messageId: realId
      };
    }
    return null;
  }

  // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
  async function isQuoteTargetSelf(message, kind, id, selfId) {
    if (!Array.isArray(message) || selfId == null) return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  // ── 二代仿真模式（reserved2）唤醒调度 ──────────────────────────────────
  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = []) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    // ── messageId 去重（幂等入库）────────────────────────────────────────────
    //
    // 上游健康检查、WS 重连、OneBot 网关重试都可能把**同一条**消息再投一次。
    // 不去重时同一条会被入库两次：模型看到重复消息，`unread` 长度虚高，
    // 已读水位（`lastUnreadSeq`）多走一格 —— 而水位一旦被推高就再也回不去，
    // 表现为"这条消息明明看过却算未读"或反之。
    //
    // 只对**有 messageId** 的消息去重（拍一拍等合成的条目 messageId 为 null，
    // 它们本来就可能连续多条内容相同，不能按内容去重）。
    // 用有界 LRU（保留最近 500 个 id）而不是无限 Set，避免长期运行无界增长。
    const msgId = messageId != null && String(messageId) !== '' ? String(messageId) : null;
    if (msgId && seenMessageIds.has(msgId)) return;
    if (msgId) {
      seenMessageIds.add(msgId);
      if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
        // Set 迭代顺序即插入顺序：删掉最老的若干个。
        for (const old of seenMessageIds) {
          seenMessageIds.delete(old);
          if (seenMessageIds.size <= MAX_SEEN_MESSAGE_IDS) break;
        }
      }
    }
    // 存储层的归一化**不能只留 kind/file/url/faceId**：reserved2 的图片/表情工具
    // （findMessageMedia → fetchOneBotImage / fetchMediaData）只从这里的产物取字段。
    // 丢了 emojiId/subType，fetchOneBotImage 的 isSticker 判定为假 ⇒ 市场/收藏表情会先走
    // 必然失败的 get_image、且 emoji_id 推出的 CDN 兜底整条失效（见 extractMediaFromSegments
    // 与「部分表情 20 秒超时」的根因）；丢了 summary，模型只看到「[图片1]」而不是「[表情:给你糖吃]」；
    // kind 被拍平还会让 mface（市场表情）被当成普通图片；视频被拍平成 image 后
    // 会走 acceptImageBuffer（只认 PNG/JPEG/GIF/WebP）⇒ 模型永远「获取失败」看不到视频。
    const safeMedia = Array.isArray(media) ? media.map((m) => {
      const kind = m?.kind === 'face'
        ? 'face'
        : (m?.kind === 'sticker'
          ? 'sticker'
          : ((m?.kind === 'video' || looksLikeVideo(m?.file, m?.url)) ? 'video' : 'image'));
      const item = { kind };
      if (m?.file) item.file = String(m.file);
      if (m?.url) item.url = String(m.url);
      if (m?.name) item.name = String(m.name);
      if (m?.faceId) item.faceId = String(m.faceId);
      if (m?.emojiId) item.emojiId = String(m.emojiId);
      if (m?.summary) item.summary = sanitizeMediaSummary(m.summary);
      if (m?.subType) item.subType = String(m.subType);
      return item;
    }).filter((m) => (m.kind === 'face' ? !!m.faceId : !!(m.file || m.url || m.emojiId))) : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 个最近见过的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: msgId,
      sender,
      userId: userId != null ? String(userId) : null,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainContent ?? textContent), 200),
      tail: truncateTextTail(String(plainContent ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: safeMedia,
      hasMedia: safeMedia.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.preSleepWaitSatisfiedAt = 0; // 有新消息进来，之前的“沉睡前已等待/已观察”作废
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    // 图片类消息：后台先反查一次（不阻塞入库，也不拖慢唤醒）。
    if (safeMedia.length > 0) prefetchRecognition(msg);
    // 合并转发：后台先把聊天记录正文/图片拉下来，唤醒时 0 延迟可用。
    if (safeForwardIds.length > 0) prefetchForward(safeForwardIds);
    const lowerPlain = String(plainContent ?? textContent ?? '');
    // 话题命中刷新：记忆已分槽，两槽各自记的话题都要按这条新消息刷新 lastMentionAt，
    // 否则缺席的那一槽会拿着一堆「两小时前」的旧时间戳（提示词里会误标成已搁置）。
    for (const scopeName of ['owner', 'guest']) {
      for (const t of memoryBucketOf(st, scopeName).activeTopics || []) {
        if (!t || typeof t !== 'object') continue;
        const topicHit = String(t.text || '').length > 0 && lowerPlain.includes(String(t.text || '').slice(0, 10));
        const participantHit = Array.isArray(t.participants) && t.participants.some((p) => p && lowerPlain.includes(String(p)));
        if (topicHit || participantHit) t.lastMentionAt = Date.now();
      }
    }
    saveSocialV2State();
  }

  // 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? `管理员（ownerQQ ${cfg.ownerQQ ?? ''}）` : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    saveSocialV2State();
    return msg;
  }

  function recordSentMessagesV2(key, messages) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      // 兼容两种入参：老调用方传纯文本数组；sendMessagesV2 现在传 { text, messageId }，
      // 有了 messageId 才能撤回（这也是本次加撤回时发现的老缺口）。
      const item = list[i];
      const rawText = (item && typeof item === 'object') ? item.text : item;
      const text = redactKnownTokensOnly(String(rawText ?? '')).slice(0, 200);
      const messageId = (item && typeof item === 'object' && item.messageId != null) ? String(item.messageId) : null;
      st.recentMessages.push({
        messageId,
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isOwner: false,
        ownerLabel: '',
        isSelf: true,
        time: now + i * 1000
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    // 她真的开口了：记时间点，「她说完这句没人接」才判得出来（这是心情掉 hurt 的主要来源）。
    noteSelfSpoke(emotionStore, key, now);
    saveEmotionStore();
    // AI 实际发言/参与了，说明这轮选择“继续回复”，沉睡前观察状态作废；下次想睡需重新走 5 分钟等待。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
      // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf) {
    if (kind === 'private') return 'private';
    const tr = st.wakeConfig?.triggers ?? {};
    if (tr.anyMessage) return 'anyMessage';
    if (tr.atMention) {
      const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      if (atSelf || quoteTargetIsSelf) return 'atMention';
    }
    if (tr.nameMention && selfNickname) {
      // 用 plainContent（当前消息自己的文字）：textContent 含 `[引用 某人：原文]`，
      // 引用一条恰好提到机器人昵称的旧消息不该算「叫了名字」（那是被动触发的付费回合）。
      const lower = String(plainContent ?? '').toLowerCase();
      if (lower.includes('@' + selfNickname.toLowerCase()) || lower.includes(selfNickname.toLowerCase())) return 'nameMention';
    }
    if (Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
        } else if (lower.includes(kwStr)) {
          return `keyword:${kw}`;
        }
      }
    }
    if (tr.question && isDirectedAtAi(plainContent)) return 'question';
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    if (Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
    return null;
  }

  // Only messages actually offered to the model authorize cursor-based acknowledgement.
  // Keep this receipt in memory: after a restart the model must fetch unread again.
  function readThroughSeqV2(st, additional = []) {
    const seen = new Set(st.modelSeenSeqs || []);
    for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
    const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
    const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
    const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
    let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
    // A seq may be reached only when it was offered to the model, or when the buffer
    // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
    // again). Scoping the skip to the real buffer range is what keeps this from ever
    // stepping over a still-pending message.
    const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
    while (through < lastUnread && reachable(through + 1)) through += 1;
    return through;
  }

  function noteModelMessagesV2(st, messages) {
    // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
    const unread = new Set(st.unread.map((m) => m.seq));
    st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
    for (const msg of messages) {
      if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
    }
    return readThroughSeqV2(st);
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    const ceiling = Math.min(max, st.lastUnreadSeq);
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      // 越界必须拒绝，不能夹取：这条是安全不变式——「没展示过的消息不许被确认已读」
      // （智能体只能清掉它真看见的东西；控制台浏览抬高水位后，智能体也必须重读一次）。
      // 但错误里直接带上当前安全水位 + 下一步，省掉"报错→再读 unread→再试"的往返，
      // 实测这类拒绝出现过 4 次，每次都白烧一轮。
      const ceilingOk = Number.isSafeInteger(ceiling) && ceiling >= 0;
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq'
        + (ceilingOk ? `（当前安全水位 readThroughSeq=${ceiling}，立刻用 throughSeq=${ceiling} 重试）` : ''));
      if (ceilingOk) error.readThroughSeq = ceiling;
      error.statusCode = 400;
      error.details = Number.isSafeInteger(ceiling) && ceiling >= 0
        ? { readThroughSeq: ceiling, nextAction: { tool: 'qq_mark_read', args: { throughSeq: ceiling } } }
        : undefined;
      throw error;
    }
    return seq;
  }

  function acknowledgeMessagesV2(st, throughSeq) {
    const before = st.unread.length;
    if (throughSeq === null) {
      // Compatibility for console actions and old presets; new agents pass a cursor.
      st.unread = [];
      st.lastReadThroughSeq = st.lastUnreadSeq;
    } else {
      st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
      st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
    }
    noteModelMessagesV2(st, []);
    return before - st.unread.length;
  }

  // ── 时间观念（沉睡后醒来最容易犯的错） ────────────────────────────────────
  //
  // 现象（操作者报告 + 会话实证）：AI 沉睡很久后被唤醒，看到一小时前的话仍然当成"刚发的"去接，
  // 甚至抢进早已散场的话题。根因有两层：
  //   ① 模型看到的时间是裸 epoch（`time: 1792294529471`），它根本算不出"这是 38 分钟前"
  //      → 已由 qq-model-view.js 换成 `at`/`ago`；
  //   ② 提示词里**没有任何一条规则**告诉它"旧消息不该按实时对话接"。
  // 这里补第二层：把「现在 / 最新一条多旧 / 唤醒原因那条多旧」算好直接写进去，并给分档规则。
  // 阈值可调（config.json 的 socialV2.wake.staleChatMinutes / staleSilentMinutes）。
  const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

  /** 本地 HH:MM（与消息 at 字段同一口径）。 */
  function localClockText(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function timeSenseCfg() {
    const wake = cfg.socialV2?.wake ?? {};
    const boundedMin = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : fallback;
    };
    const chatMin = boundedMin(wake.staleChatMinutes, 10, 1, 600);
    // 「默认不回」必须不早于「不算实时对话」，否则两档规则会互相打架。
    const silentMin = Math.max(chatMin, boundedMin(wake.staleSilentMinutes, 120, 5, 2880));
    return { chatMin, silentMin };
  }

  /** 唤醒原因里带的本地 seq（形如 `atMention@seq194`），没有就 null。 */
  function wakeReasonSeq(reason) {
    const match = /@seq(\d+)$/.exec(String(reason ?? '').trim());
    if (!match) return null;
    const seq = Number(match[1]);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  }

  function findV2MessageBySeq(st, seq) {
    if (!st || !Number.isSafeInteger(seq)) return null;
    for (const list of [st.unread, st.recentMessages]) {
      const hit = (Array.isArray(list) ? list : []).find((m) => m && m.seq === seq);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * 【时间感】规则块。没有可判断的消息时返回空串（引导/定时唤醒不必背这段）。
   *
   * 注意阈值必须和 §timeSenseCfg 一致，否则模型会看到自相矛盾的两档。
   */
  /**
   * 给唤醒原因补上触发消息的 seq（形如 atMention@seq194），并拒绝给定时器类原因加后缀。
   * 下游 wakeReasonSeq / findV2MessageBySeq / 提示词里的「这条多久前发的」全靠它。
   */
    function wakeReasonWithSeq(reason, seq) {
    const base = String(reason ?? '').trim();
    if (!base) return base;
    // 已经带过 seq 的不重复加。
    if (wakeReasonSeq(base)) return base;
    // 只给「由某条消息触发」的唤醒加后缀：定时器类（timeout/replyCheck/selfstudy…）
    // 和事件类（poke/voicelab/selfstudyend/catchup）都不该被塞一个假 seq，
    // 否则 buildWakePromptV2 里按 reason 精确匹配的分支会全部落空。
    const name = base.replace(/@seq\d+$/, '').split(':')[0];
    if (!SEQ_WAKE_BASES.has(name)) return base;
    const n = Number(seq);
    if (!Number.isSafeInteger(n) || n <= 0) return base;
    return base + '@seq' + n;
  }

  // 只有这些唤醒是由具体某条消息触发的，@seq 后缀才有意义。
  const SEQ_WAKE_BASES = new Set(['private', 'atMention', 'nameMention', 'keyword', 'question', 'speaker', 'anyMessage', 'probability']);
  function buildTimeSenseLine(st) {
    const now = Date.now();
    const newest = [...(Array.isArray(st.unread) ? st.unread : [])].reverse().find((m) => m && !m.isSelf)
      || [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf)
      || null;
    if (!newest) return '';
    const ageText = describeAge(newest.time, now);
    if (!ageText) return '';
    const { chatMin, silentMin } = timeSenseCfg();
    const sender = String(newest.sender || '未知');
    const ageMin = Math.max(0, Math.floor((now - Number(newest.time)) / 60000));
    const staleNow = ageMin >= chatMin;
    const tooOld = ageMin >= silentMin;
    const lines = [
      `【时间感：先看消息多旧，再决定怎么开口】现在 ${localClockText(now)}；最新一条来自「${sender}」，是 ${ageText} 之前发的（${localClockText(newest.time)}）。`,
      '- 消息里的 at 是本地时间、ago 是距现在多久；开口前先确认最新那条的 ago，不要凭感觉当成"刚刚"。',
      `- ${chatMin} 分钟以内：正常接，当实时对话。`
    ];
    // 中间档只在两档阈值真的分开时才写：silentMin === chatMin 时写「60～60 分钟」是自相矛盾的废话。
    if (silentMin > chatMin) {
      lines.push(`- ${chatMin}～${silentMin} 分钟：可以接，但别用"刚""哈哈哈刚看到"这类实时语气；先确认这个话题还在不在、对方还在不在。`);
    }
    lines.push(`- 超过 ${silentMin} 分钟：默认不回，直接 qq_mark_read 收尾；只有当那条明确是找你/提问你、而且回答现在仍然有用时才回，并且开头要带时间感（"这条我才看到""过了挺久才看到"）。`);
    if (staleNow) {
      lines.push(`⚠️ 本次属于「旧账」：最新消息已经是 ${ageText} 前，${tooOld ? `超过 ${silentMin} 分钟` : `超过 ${chatMin} 分钟`}。不要用秒回语气，也不要把别人的旧话题当现在的事接。`);
    }
    return `${lines.join('\n')}\n\n`;
  }

  function buildWakeSnapshotV2(key) {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 6000, 500, 20000);
    const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    // 一次快照只取一次 now：同一批消息的 ago 必须彼此可比。
    const now = Date.now();
    const newestIncoming = [...(Array.isArray(st.unread) ? st.unread : [])].reverse()
      .find((m) => m && !m.isSelf) || null;
    const newestAgo = newestIncoming ? describeAge(newestIncoming.time, now) : '';
    const packet = {
      messages: [],
      recent: [],
      // now / newestAgo 让模型不必自己换算：最新一条多旧，直接写在快照头上。
      now: localClockText(now),
      ...(newestAgo ? { newestAgo } : {}),
      unreadCount: st.unread.length,
      includedUnreadCount: 0,
      readThroughSeq: readThroughSeqV2(st),
      partial: st.unread.length > 0
    };
    const tryAdd = (field, msg) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(compactModelMessage(msg, { now }));
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < st.unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < st.unread.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      // Oldest unread first: a budget cutoff must not silently acknowledge unseen messages.
      for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unread = new Set(st.unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    return packet;
  }

  function replyTimingV2(st) {
    const minimum = Number(cfg.socialV2?.wait?.minQuietAfterNewMs);
    const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(cfg.socialV2?.wait?.maxMs) || 600000));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
    const value = Number(st.lastIncomingAt);
    const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
    return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
  }

  // 机器人自己的身份（昵称 + QQ 号）。**必须显式写进 prompt**：
  // agent 能看到的消息里只有 "@樰" 这串文本，没人告诉它"樰"就是它自己，于是它会把
  // @自己 当成 @别人、已读不回（issue #29）。群名片可能与昵称不同，但 at/引用段里
  // 带的是 QQ 号，所以两条都给。
  function selfIdentityTextV2() {
    const name = String(selfDisplayName || '').trim();
    const id = String(selfUserId || '').trim();
    if (!name && !id) return '';
    const label = name ? `「${name}」` : '（昵称未取到）';
    const idText = id ? `（QQ ${id}）` : '';
    const callBits = name
      ? `消息里出现「@${name}」、有人叫「${name}」、或引用你的消息，指的都是你 —— 不要当成别人`
      : '被 @、被叫到你的昵称、或引用你的消息，指的都是你 —— 不要当成别人';
    return `【你的身份】你在 QQ 上的昵称是${label}${idText}。${callBits}；群名片可能与昵称不同，at/引用段里带${id ? ` ${id} ` : '你的 QQ 号'}就是在叫你。\n\n`;
  }

  // 开窗补看：作息窗口关闭期间消息只入库、不唤醒（六道门禁），所以模型上下文里是空的。
  // 窗口打开的那一刻把它积压的消息用「只看不回」的回合读一遍 —— 之后回复才有上下文，旧消息也被标已读，不会重复触发。
  // 关窗那一刻不做事，只是重新把定时器对到下一个开窗点，所以这里按「下一个边界」自旋。
  // 开窗那一刻会话可能正忙（AI 正在处理别人的消息），这时补看不能直接丢掉：
  // 60s 后重试，最多 5 次；窗口一旦关掉就放弃（等下个开窗点再说），也不跟正常回合抢。
  function retryCatchupLater(key, attempt = 1) {
    const exist = catchupRetryTimers.get(key);
    if (exist) return;
    if (attempt > 5) { log(`[作息] 开窗补看放弃 ${key}：重试 ${attempt - 1} 次仍然忙`); return; }
    const win = activeWindowState(cfg);
    if (!win.active) return;
    if ((Number(win.untilNextChangeMs) || 0) < 70000) { log(`[作息] 开窗补看跳过 ${key}：离关窗不到 1 分钟`); return; }
    const timer = setTimeout(() => {
      catchupRetryTimers.delete(key);
      const st = socialV2.conversations.get(key);
      if (!st || !Array.isArray(st.unread) || st.unread.length === 0) return;
      const w = activeWindowState(cfg);
      if (!w.active) { log(`[作息] 开窗补看放弃 ${key}：窗口已关闭`); return; }
      if (isConversationBusyV2(key, st)) { retryCatchupLater(key, attempt + 1); return; }
      log(`[作息] 开窗补看重试 ${key}：积压 ${st.unread.length} 条（第 ${attempt} 次补试）`);
      void sendWakePromptV2(key, 'catchup').catch((error) => log(`[作息] 开窗补看异常 ${key}:`, error?.message ?? error));
    }, 60000);
    timer.unref?.();
    catchupRetryTimers.set(key, timer);
  }
  function scheduleCatchupAtNextBoundary() {
    if (catchupTimer.id) { clearTimeout(catchupTimer.id); catchupTimer.id = null; }
    const win = activeWindowState(cfg);
    if (!win.enabled) return;  // 全天活跃：没有「开窗」这回事，不需要补看
    const delay = Math.max(5000, Number(win.untilNextChangeMs) || 0) + 2000;
    catchupTimer.id = setTimeout(() => {
      catchupTimer.id = null;
      try {
        const nowWin = activeWindowState(cfg);
        log(`[作息] 补看边界触发：active=${nowWin.active} 会话数=${socialV2.conversations.size}`);
        if (!nowWin.active) return;  // 这次边界是关窗，什么都不做，下一轮对到开窗点
        for (const key of socialV2.conversations.keys()) {
          if (!isSessionAllowedInCurrentMode(key)) continue;
          const st = socialV2.conversations.get(key);
          if (!st || !Array.isArray(st.unread) || st.unread.length === 0) continue;
          if (isConversationBusyV2(key, st)) {
            log(`[作息] 开窗补看推迟 ${key}：会话正忙，60s 后重试`);
            retryCatchupLater(key, 1);
            continue;
          }
          log(`[作息] 开窗补看 ${key}：积压 ${st.unread.length} 条（只看不回）`);
          void sendWakePromptV2(key, 'catchup').catch((error) => log(`[作息] 开窗补看异常 ${key}:`, error?.message ?? error));
        }
      } finally {
        scheduleCatchupAtNextBoundary();
      }
    }, delay);
    catchupTimer.id.unref?.();
    log(`[作息] 补看定时器已就位：${Math.round(delay / 1000)}s 后判定（当前${win.active ? '活跃' : '静默'}）`);
  }
  // 自己的官方形象参考图（正常比例 + Q 版）：每轮唤醒都必须带，否则模型画自己时
  // 全靠文字想象，出来就是「蓝发猫耳女仆」这类跑偏的图（2026-10-27 爸爸反馈「她画的老是不对」）。
  // 路径必须落在会话工作区内：DSH 的 edit_image 只接受工作区里的 source_path，
  // 传工作区外的绝对路径会直接报 must stay inside the session workspace。
  function officialLookHintV2() {
    const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
    const refsDir = path.join(dir, 'refs');
    const fwd = (p) => p.replace(/\\/g, '/');
    const pick = (name) => {
      const p = path.join(refsDir, name);
      return fs.existsSync(p) ? fwd(p) : '';
    };
    // 清单只列 refs 目录里真实存在的文件（pick 会跳过缺失的），别写死想当然的名字
    const sets = [
      ['04 繁复荷叶边短款女仆装（FRONT/SIDE/BACK 三视图设定卡，取服装最准）', '04-04-detailed-short-maid.png'],
      ['05 Q 版蓝女仆 chibi', '05-05-chibi-blue-maid.png'],
      ['08 深蓝长款女仆装立绘 + 白围裙小鲸鱼印花（日常默认，一张一个视角，画全身最稳）', '1769.png'],
      ['10 Q 版默认', 'fish_chibi.png'],
    ];
    const rows = sets.map(([label, file]) => ({ label, p: pick(file) })).filter((r) => r.p);
    if (!rows.length) return '';
    const menu = rows.map((r) => '- ' + r.label + ' -> ' + r.p + '\n').join('');
    // 默认项也跟着真实文件走：1769.png 曾经缺失过，写死「没点就用 08」会指向一个空路径。
    const defRow = rows.find((r) => r.label.startsWith('08')) || rows[0];
    const defNo = defRow.label.slice(0, 2);
    return '【你自己的形象·画图规则（先读再动手）】\n'
      + '身份锚点（每张图都必须保住，姿势随便改但这些不许丢）：' + ((fishIdentity().cn || {}).oneLine || '深蓝到亮蓝渐变的长卷发、蓝色眼睛、一对蓝色鲸鳍耳、深蓝鲸尾一条') + '。\n'
      + '鲸鳍耳是鲸鱼的鳍状耳：不许画成猫耳、精灵耳、人耳，也不要额外再长一对人耳。\n\n'
      + '【设定集·用哪套听对方的，别自己乱挑】\n'
      + menu
      + `选法：对方点了哪套（说「04」「三视图」「05」「Q 版」「08」「立绘」）就用那一张的路径；没点就用 ${defNo}，要 Q 版用 05 或 10。\n`
      + '  · 旧编号 01/02/03/06/07 那批配色卡已经删了，别去找；对方提旧编号就按最接近的现有套画，或者问一句要哪套。\n'
      + '姿势、镜头、场景、光照、表情随便发挥，但「她本人」的脸不许变：脸型与五官比例、眼睛大小与眼型瞳色、发色与发型（含刘海和呆毛走向）、发饰位置、服装设计（领口、围裙、裙摆、刺绣、配色）——这些改了就是换了个人，比构图好看重要得多。\n\n'
      + '【绝对不许（群里出过这些怪图）】\n'
      + '1. 带 FRONT/SIDE/BACK 三视图和英文字母的那种设定卡（04 那张）只能当服装参考。成品里只许有一个人、一个视角、一个完整身体：不许正面和背面同框，不许把脸朝前和屁股朝前拼在一张图里，不许出现第二个相同的人。\n'
      + '2. 不许出现任何文字：编号、FRONT/SIDE/BACK、标题、海报边框、白纸背景、分镜格、对话框、水印、签名，一律清掉。\n'
      + '3. 鲸尾只有一条，只能从后腰/尾椎处自然长出。绝对不许从裆部长出来、不许从屁股缝里钻出来、不许横着插在身前、不许画成两条或者画成老鼠尾巴。\n'
      + '4. 不许把下体画成外凸的肉块或器官：露点就正常画人体结构，宁可含蓄也不能画成怪物。\n\n'
      + '【素材库·LoRA（全量，动手前先看这张表）】\n'
      + '下面这张表是桥接每次实时扫 loras 目录生成的，装了新的就会有，按中文挑就行。要触发词细节、同一角色多版本比较，再调 qq_list_loras（带会话令牌）。\n'
      + buildLoraCatalogLines()
      + '（上面是实时扫出来的全量，有新增不用我改代码。想看触发词和底座细节就调 qq_list_loras。）\n'
      + '- 【能叠，别只叠一个】角色 1 个 + 画质增强 1 个 + 画风 1 个 + 姿势/表情 1 个，最多 4 层，全写在同一串 prompt 最前面：lora:A.safetensors:0.85, lora:B.safetensors:0.5, lora:C.safetensors:0.4, 触发词, 你自己的描述...\n'
      + '  · 权重梯度：角色 0.8~0.9 ｜ 画质增强（Smooth_Booster / StS 细节滑块 / detailed hand focus）0.35~0.55 ｜ 画风（彩线描边 / 和服 / Front Innocent）0.3~0.5 ｜ 姿势表情（Female_POV / Big_mouths / Ohogao / 高潮姿势）0.55~0.75。\n'
      + '  · 同一底座才叠得动：二次元线全用 sdxl 那批，写实线只用 qwen_image_2 那批。跨底座必糊成废图。\n'
      + '  · 叠满四个容易过曝或被画风吃掉脸：不对劲就先砍一个画风，或把画风降到 0.25。想要画风冲一点就把角色降到 0.75、画风提到 0.6。\n'
      + '  · 文件名逐字照抄，带空格括号的照原样写（lora:detailed hand focus style illustriousXL v1.1.safetensors:0.45）。\n'
      + '- 【两条线，别混用】看 base 底座选 workflow：\n'
      + '  · 二次元/插画/立绘（默认走这条）：workflow 用「角色-自装LoRA(Illustrious)」，只配 base 是 sdxl_base_v1-0 / sdxl_base_v0-9 / sdxl_a1111_compat 的 LoRA（也就是下面中文对照里除写实线以外的全部）。\n'
      + '  · 写实/真人质感/照骗（对方说要真人的、写实的、照片感的就走这条）：workflow 换成「qwen-image-api.json」（Qwen-Image-2.1 本地写实线），LoRA 用 base 是 qwen_image_2 的那批：High quality、Qwen-Image-2.1 Manga to Photo V1（动漫转真人）、Qwen2.1_Anything2RealCharacters（任意图转真人）、lenovo_qwen21、Nick_2anime_QwenImage2.1、genshintcg_style_qwen21、Ricklistic。\n'
      + '  · 拿不准 workflow 叫什么：先不填 workflow 直接调一次，报错信息会列出可用列表，从里面挑带 Qwen/千问 的写实线或 Illustrious 的二次元线，别硬猜第三个名字。\n'
      + '  · 写实线配错了底座会糊成废图（比如拿 qwen 的 LoRA 配 Illustrious workflow，或者反过来），所以调之前先看消息里说的是要二次元还是要真人。\n'
      + '- 写法：generate_image(provider="comfyui", workflow="角色-自装LoRA(Illustrious)", prompt="lora:文件名.safetensors:0.8, 触发词, 你自己的描述...")。\n'
      + '- 【成品角色档，别自己拼 LoRA】下面这些 workflow 已经把角色 LoRA 焊死在里面（权重 0.8），prompt 只写画面，不用再写 lora: 标签 —— 写了等于叠两层，脸会崩：\n'
      + '  · 角色-菲比(Illustrious)｜角色-胡桃(Illustrious)｜角色-椿(Illustrious)｜角色-坎特蕾拉(Illustrious)｜角色-卡提希娅(Illustrious)｜角色-绯雪(Illustrious)｜角色-守岸人(Illustrious)｜角色-Elysia(Illustrious)\n'
      + '  · 风格-原神TCG(Qwen)：原神 TCG 卡牌画风（写实线）。\n'
      + '  · 要画这几个角色就挑对应档，prompt 只写「在做什么、什么镜头、什么光」。\n'
      + '- 清单里没有的角色，才自己拼 LoRA（比自己硬描述准得多）；实在没有对应风格就纯文字描述，别硬凑一个不相关的 LoRA。\n'
      + '- 走参考图那条（edit_image）只有「参考图-编辑(Qwen2.1)」认 lora:，而且只吃 qwen_image_2 底座那几个（High quality / Nick_2anime / Ricklistic / hina_asianMix / qwen21鲸鱼），作用是提清晰度、换质感、真人化；它改不动「这个人是谁」，所以画 LoRA 角色还是回 Illustrious 那条，两条别混着来。\n\n'
      + '做法：edit_image(source_path=上面选中的那张路径, workflow=按下面的档位挑, prompt=身份句+干净句+这一张自己的画面描述)。\n'
      + '【档位·按「要改多少」挑，别一个档走到底】\n'
      + '· 参考图-轻改（denoise 0.32）：只换表情、光线、手里的小道具，姿势和脸都别动。想让她「同一个人换个心情」就用这档。\n'
      + '· 参考图-竖版（0.46）：日常主力。换镜头（近景/半身/侧脸/回头）、换表情、换光线；姿势只能小改（手臂位置、重心、转身角度）。\n'
      + '  · 注意：denoise 低于 0.5 时它压根改不动大姿势，这时候在 prompt 里硬要「坐到床上」「躺下」会跟原图的站姿打架，出手糊成肉团。要换大姿势就直接上「参考图-编辑(Qwen2.1)」，退一步才用「参考图-平衡」。\n'
      + '· 参考图-平衡（0.58）：换大姿势（躺/趴/蹲/跳到一半）、换场景、换构图。姿势要真变就用这档。\n'
      + '· 参考图-重绘（0.72）：几乎从头重画，只借她的长相和配色。最不保脸，除非对方就是要大变样，否则别用。\n'
      + '· 参考图-编辑(Qwen2.1)（默认主力，走模型原生编辑）：要换大姿势又要她好看、手不畸形，就用这档。你只管用中文写一句指令（「让她趴在床上，一只手托着下巴，脚在身后翘起」），动作、场景、光线它自己会安排，托腮的手、脚趾都不会糊成肉团。\n'
      + '  · 这档有两个必须：① prompt 开头先钉死风格「anime illustration style, 2D anime drawing, cel shading, clean line art, 」，不钉就出真人 cos 照；② 服装和发型细节它可能重画，想保住就把细节写进 prompt（「深蓝色立领配金色盘扣、胸前粉色蝴蝶结、白色围裙」「蓝色渐变长发、鲸鳍形状的耳朵」），参考图越小越容易丢。\n'
      + '  · 它不认 denoise 那套，别看改多少，只要不是「只换表情」就直接上这档；比「平衡」自然得多。\n'
      + '  · 一次要等一分多钟，别连着抽三四张；想再要一版就换点描述重来，别原地重刷。\n'
      + '· 参考图-方版（1024×1024）：参考图本身是方形/Q 版/三视图设定卡（fish_chibi、04 三视图、05 Q 版那几张）时用这档，中心裁切不会切掉头顶。\n'
      + '· 参考图-强锁定（1024×1024 / denoise 0.36）：方形参考图 + 只想微调时用。\n'
      + 'prompt 里必须有两句硬话，缺一句画面就废：\n'
      + buildIdentityAnchorLine()
      + '② 干净句：no text, no letters, no watermark, no poster border, no paper margin, no panel layout\n'
      + '【别每次都一个味儿】连着出图必须换维度，至少换两个：\n'
      + '· 镜头：近景/半身/全身/俯拍/仰拍/侧后方/背影/过肩\n'
      + '· 光线：窗边侧光/逆光/黄昏/霓虹/闪光灯直打/台灯暖光/阴天散射/月光\n'
      + '· 场景：卧室/厨房/浴室/教室/电车/便利店/雨天街头/海边/被炉里/被窝里/书桌前\n'
      + '· 动作：趴着/坐着/蹲着/踮脚/回头/抱着枕头/托腮/伸懒腰/系围裙带子\n'
      + '· 表情：困/羞/得意/发呆/生气/偷笑/被戳到\n'
      + '不要连着两张白底全身站姿、同一句开场、同一个构图——那样一看就是套模板。\n'
      + '【文生图那条线别用来画她本人】generate_image 的「角色-自装LoRA(Illustrious)」、上面那批成品角色档、以及写实线的 Qwen 工作流，是画别人家角色和真人质感图用的；画她自己一律 edit_image 走参考图，除非对方明说不要参考图。\n'
      + '【图发去哪儿】QQ 那边（群里/私聊里）要的图才用 qq_send_local_image 发过去；主人在 DSH 会话里让你画图时，发 QQ 会被拦下来（返回 403，理由里写着「会话内对话」），直接把图片路径写在正文里就行，别反复重试。\n\n';
  }

  // 这一轮到底是谁在跟她说话：唤醒原因定位到具体那条消息，定位不到就看最后一条入站。
  // 分会话槽、角色卡、称呼纪律三处都靠这一个判定，必须唯一来源，否则三处会给出不同答案。
  function scopeOwnerFor(key, reason, forcedOwner) {
    // 【唯一来源优先】入站那一刻 isOwner 就已经算好了，由 scheduleWakeV2 → sendWakePromptV2 一路带下来。
    // 事后从 unread/recentMessages 反查并不可靠：那条消息可能已被标读、被 unreadLimit 挤掉，
    // 或者后面又插进一句群友的话 —— 反查就会把 @ 判成群友，管理员槽永远建不起来
    // （实测 16:18:27 / 16:28:34 两次 @ 全落进 group:780075412#guest）。
    if (typeof forcedOwner === 'boolean') return forcedOwner;
    // 【判定改进】唤醒对象以「未读队列」为准：未读里最后一条非自己消息，才是这一轮要回的人。
    // 旧版只看 recentMessages（含已处理的历史），暂存/合并补发时经常取到上一条（往往是管理员），
    // 于是群友触发也判成 owner、群友槽 #guest 永远建不起来。
    if (String(reason ?? "").startsWith("selfstudy")) return false;
    try {
      const st = getSocialV2State(key);
      const seq = wakeReasonSeq(reason);
      const trig = seq ? findV2MessageBySeq(st, seq) : null;
      if (trig) return !!trig.isOwner;
      const newestIncoming = (list) => [...(Array.isArray(list) ? list : [])]
        .reverse().find((m) => m && !m.isSelf);
      const fromUnread = newestIncoming(st.unread);
      if (fromUnread) return !!fromUnread.isOwner;
      const fromRecent = newestIncoming(st.recentMessages);
      return !!fromRecent?.isOwner;
    } catch {
      return false;
    }
  }

  // [patch-study-notes-v2] 她自习学到的东西必须落盘：会话会被重置、上下文会满，笔记不会。
  const STUDY_NOTES_FILE = path.join(STATE_DIR, 'study-notes.json');
  const STUDY_NOTES_MAX = 600;
  function readStudyNotes() {
    try {
      const data = JSON.parse(fs.readFileSync(STUDY_NOTES_FILE, 'utf8'));
      return Array.isArray(data && data.notes) ? data.notes : [];
    } catch { return []; }
  }
  function saveStudyNotes(notes) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(STUDY_NOTES_FILE, JSON.stringify({ notes }, null, 2));
      return true;
    } catch (error) {
      log('学习笔记写入失败：' + (error && error.message ? error.message : error));
      return false;
    }
  }
  function appendStudyNote(input) {
    const o = input && typeof input === 'object' ? input : {};
    const topic = String(o.topic || '').trim();
    const note = String(o.note || '').trim();
    if (!topic && !note) return null;
    const list = readStudyNotes();
    const entry = { id: crypto.randomBytes(6).toString('hex'), at: new Date().toISOString(), topic: topic || note.slice(0, 30), note, source: String(o.source || '').trim(), tags: Array.isArray(o.tags) ? o.tags.map((t) => String(t).slice(0, 20)).slice(0, 6) : [], key: String(o.key || '').trim() };
    list.push(entry);
    while (list.length > STUDY_NOTES_MAX) list.shift();
    saveStudyNotes(list);
    log('[笔记] 新增「' + entry.topic + '」（共 ' + list.length + ' 条）');
    return entry;
  }
  function studyNoteHintV2(limit) {
    const list = readStudyNotes();
    if (!list.length) return '';
    const NL = String.fromCharCode(10);
    const n = Math.max(1, Number(limit) || 20);
    const lines = list.slice(-n).map((x) => {
      const topic = String(x.topic || '').trim();
      const note = String(x.note || '').trim();
      if (!note || note === topic) return '- ' + (topic || note).slice(0, 200);
      // 标题就是正文开头（自动笔记常见）时别再重复一遍，省字数也更好读
      if (topic && note.startsWith(topic)) return '- ' + note.slice(0, 200);
      return '- ' + topic + '：' + note.slice(0, 200);
    });
    return ['【你自己记的笔记】', ...lines, '（共 ' + list.length + ' 条；上面是最近 ' + Math.min(n, list.length) + ' 条。被人问到你笔记里有的事，先照上面的说；问到没把握、或者要细节/原文/链接的，先 qq_study_note(action="search", query="关键词") 搜一遍再答，搜不到就说不清楚，**绝对不许编**。）', ''].join(NL) + NL + NL;
  }
  // [chromecookies] 站点专用 cookies 文件：state/cookies/<站点>.txt（Netscape 格式，浏览器插件导出）。
  // [studyreport] 自习开始/结束的私聊报备（不依赖模型是否听话）

  // [studyreport] 自习结束只报一句「去了哪儿」，正文只进笔记，不再贴给 owner

  function forwardStudyReportV2(key, text) {
    // [studyreport] 不再拼模板，直接把她自己说的第一句原文转达给爸爸（她说什么就是什么）。
    try {
      if (!String(key || '').includes(STUDY_SLOT_SUFFIX)) return;
      const body = String(text || '').trim();
      if (!body) return;
      const ownerQQ = Number(cfg.ownerQQ || 0);
      if (!ownerQQ) return;
      const NL = String.fromCharCode(10);
      let flat = body.split(NL).join(' ').split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(9)).join(' ');
      while (flat.indexOf('  ') !== -1) flat = flat.split('  ').join(' ');
      flat = flat.trim();
      if (flat.indexOf('站点：') === 0) flat = flat.slice(3).trim();
      if (flat.indexOf('站点:') === 0) flat = flat.slice(3).trim();
      if (flat.indexOf('【') === 0) flat = flat.replace(String.fromCharCode(0), '');
      if (!flat) return;
      const stops = '。！？!?~～';
      let cut = flat.length;
      for (let i = 0; i < flat.length; i += 1) {
        if (stops.indexOf(flat[i]) !== -1) { cut = i + 1; break; }
        if (i >= 59) { cut = 60; break; }
      }
      const first = flat.slice(0, cut).trim();
      if (!first) return;
      sendToQQ('private:' + ownerQQ, first);
      log('[studyreport] 转达: ' + first);
    } catch (error) { log('[studyreport] 发送异常:', error?.message ?? error); }
  }

  const COOKIE_FILE_ALIASES = [
    ['douyin', ['douyin.txt']],
    ['bilibili', ['bilibili.txt']],
    ['kuaishou', ['kuaishou.txt']],
    ['xiaohongshu', ['xiaohongshu.txt']],
    ['youtube', ['youtube.txt']],
    ['weibo', ['weibo.txt']],
    ['zhihu', ['zhihu.txt']],
    ['tieba', ['BaiduTieba.txt', 'tieba.txt']],
    ['baidu', ['BaiduTieba.txt', 'tieba.txt']],
  ];
  function defaultCookiesFileFor(rawUrl) {
    // [cookiesmap] 浏览器插件导出的文件名不统一（BaiduTieba.txt 这种），按域名关键词查别名表。
    try {
      const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
      const dir = path.join(STATE_DIR, 'cookies');
      if (!fs.existsSync(dir)) return null;
      const names = [];
      for (const pair of COOKIE_FILE_ALIASES) {
        if (!host.includes(pair[0])) continue;
        for (const f of pair[1]) if (!names.includes(f)) names.push(f);
      }
      for (const f of [host + '.txt', 'default.txt']) if (!names.includes(f)) names.push(f);
      for (const name of names) {
        const file = path.join(dir, name);
        if (fs.existsSync(file)) return file;
      }
      return null;
    } catch { return null; }
  }
  function buildWakePromptV2(key, reason, forcedScopeOwner = null) {
    // 【按对象切人格】这一轮谁触发就用谁那版人格卡：ownerQQ 触发 → current-role.json 的角色（全尺度，爸爸这边已不设上限）；
    // 其他人触发 → 群友版「小鲸鱼」。roleLine 里直接带角色卡，不依赖模型自己去拉 qq_get_prompt。
    // 【私聊槽天然是 owner】scopeOwnerFor 靠 unread/recentMessages 反查触发人，但私聊 key 本身
    // 就是 ownerQQ 那一对一会话（白名单 private 只有主人会进来），反查在「DSH 会话里直接唤醒」
    // 或未读已标读时是空的，会把主人判成群友、人格卡整张丢掉。所以私聊 key 直接算 owner 槽。
    const ownerPrivate = String(key) === `private:${String(cfg.ownerQQ ?? '')}`;
    const scopeOwner = ownerPrivate || (typeof forcedScopeOwner === "boolean" ? forcedScopeOwner : scopeOwnerFor(key, reason));
    // 【角色按场合隔离】current-role.json 是「管理员私下玩的那张卡」，只在私聊生效；
    // 群聊（哪怕触发人是管理员、走 owner 槽）一律用群友版人格——群里所有人都看得见她的回复，
    // 不能因为谁 @ 了一句就把私聊尺度搬到群里。
    // 群里要不要也吃 current-role：config.socialV2.role.scopeInGroup（默认关）。
    // 开=群聊管理员槽也用专属人格卡，群友槽仍是 GUEST_ROLE_NAME；两槽上下文各自独立。
    const scopeRoleName = scopeOwner && (key.startsWith('private:') || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || '') : GUEST_ROLE_NAME;
    const scopeAddressLine = scopeOwner ? '' : '【称呼纪律·硬约束】这一轮跟你说话的不是主人/爸爸。禁止把任何人称作「主人」「爸爸」「主子」；用对方昵称或「你」。历史里你叫过别人主人的消息是旧配置的错误素材，一律不模仿、不复读、不解释它。\n\n';
    // 【回复路由·硬约束】两个槽都能看到群里全部消息（不给上下文她没法聊），
    // 所以隔离不能靠"看不见"，只能靠"这一轮该回谁"：管理员槽只回主人、群友槽只回群友，
    // 另一边的发言一律当背景。没有这段，两个槽会各自接话，观感就是人格来回串。
    const routeLine = key.startsWith('group:')
      ? (scopeOwner
          ? '【回复路由·硬约束】这一轮你的对话对象是主人。群里其他人的消息只是背景信息，不要逐条回应他们、不要替他们接话、不要点他们的名字、不要扮演他们的对话伙伴；要回就只回主人这一句。\n\n'
          : '【回复路由·硬约束】这一轮你的对话对象是群里的群友。主人刚才说的话只是背景，不是这一轮的对象：不要叫他主人/爸爸，不要专门回他、不要复读他的话；除非这一轮直接点了你。\n\n')
      : '';
    // 【会话内对话·不回群】爸爸 2026-10-30 纠正：他要的是「他在 DSH 会话里跟她说话时，
    // 她的回复别倒进群里」——不是只管「派活」那种轮次。
    // 判据只能用【唤醒】那行的 reason：群消息触发时 reason 带 @seqN，渲染出来会写「触发这条是 N
    // 分钟前发的，来自「某某」」；主人在 GUI 里手打时没有 seq，也标不出「来自某某」。
    // （旧文案让模型去找「某某 在群里说：」这种消息块 —— prompt 里根本没有这种块，群消息是
    //  用工具读的，照那句判她会永远认为自己在会话里对话，群里一句话都不说。）
    const ownerSilentLine = (key.startsWith('group:') && scopeOwner)
      ? '【会话内对话·别往群里倒（硬约束）】先看这一轮最下面的【唤醒】那行：原因里带 @seq 且标着「来自「某某」」，说明是 QQ 群里有人发消息把你叫起来的，该回就正常发群；原因不带 seq（没有「触发这条是…前发的，来自…」那句），就是主人直接在 DSH 会话里跟你说话，你的回复只写在正文里，一个发群工具都别调：qq_send_message、qq_send_group_message、qq_send_burst、qq_reply、qq_send_sticker、qq_send_poke、qq_send_voice、qq_send_local_image 全部禁用，连「我去看看」「稍等」这种预告也别发。三种例外照常发群：① 主人明确说「在群里说」「回群里一句」「发群」；② 原因是群消息触发、且是点你或接你的话；③ 自习播报、主动机会这类本来就该她开口的。已经不小心发出去了，就用发送工具返回的 messageId 调 qq_recall_message 撤回。\n'
      : '';
    const roleSwitchLine = roleSwitchNotice(slotKeyForScope(key, scopeOwner ? 'owner' : 'guest'), scopeRoleName);
    // 角色卡按 injectEveryNWakes 的节奏注入：首次/换卡后全量，其余只给一行提醒。
    // 早期实现只给「角色名 + 请自行调用 qq_get_prompt」，实测模型几乎不会去调，人格卡等于没生效。
    // 群友槽（GUEST_ROLE_NAME=小鲸鱼）没有卡文件，只点名、不进节奏计数，否则每轮都会多一段「角色卡为空」。
    const guestRoleSlot = !scopeRoleName || scopeRoleName === GUEST_ROLE_NAME;
    const rolePick = guestRoleSlot ? { text: '', full: false } : roleForWake(slotKeyForScope(key, scopeOwner ? 'owner' : 'guest'), { roleName: scopeRoleName });
    if (scopeRoleName && !guestRoleSlot) {
      log(`[role] 唤醒提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${scopeRoleName}」`);
    }
    // 切换提示必须独立生效：回到默认人格时 scopeRoleName 是空的，若还挂在 roleLine 里面就丢了。
    const roleLine = scopeRoleName
      ? (guestRoleSlot
        ? '【当前角色】' + scopeRoleName + '\n\n' + scopeAddressLine + routeLine + ownerSilentLine + roleSwitchLine
        : (rolePick.full
          ? '【当前角色】' + scopeRoleName + '\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n' + (rolePick.text || '（角色卡为空，按仿真提示词行动）') + '\n【角色卡结束】\n\n' + scopeAddressLine + routeLine + ownerSilentLine + roleSwitchLine
          : rolePick.text + '\n\n' + scopeAddressLine + routeLine + ownerSilentLine + roleSwitchLine))
      : (routeLine + ownerSilentLine + roleSwitchLine);
    const identityLine = selfIdentityTextV2();
    const officialLookLine = officialLookHintV2();
    const st = getSocialV2State(key);
    // 【记忆分槽】下发的令牌是本槽的，记忆也只读本槽那一份：
    // 管理员那一路记下的「对主人的印象/答应过的事」不会漏进群友那一轮，反之亦然。
    const memoryScope = 'guest';
    const slotToken = slotTokenOf(st.agentToken, memoryScope) || st.agentToken;
    const tokenLine = `【会话令牌】${slotToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const memoryText = formatMemoryV2(st, memoryScope);
    // 【单槽 2026-10-29】群聊只有一份记忆、一个人格，不再分管理员/群友两槽。
    const slotLine = '';
    const memoryLine = memoryText ? `${memoryText}\n\n` : '';
    // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
    // 避免唤醒 prompt 出现两份黑话表。
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = '【反AI味】你不是客服：不用有求必应，可以装傻、已读乱回、拒绝推荐；少用“一绝/真管用/保证/绝对”这类词。\n\n';
    // 出站正文别写本机路径：SENSITIVE_RE（src/sensitive.js）会把盘符绝对路径、UNC 网络路径、
    // /home /Users /etc 这类 Linux 路径、以及 token/密码之类的赋值形态判成敏感信息，
    // 一旦命中，整条回复会在审计处被整段丢弃（群友收不到，只收到拦截提示）。
    // 这里做行为层规避：唤醒 prompt 直接要求只报文件名，不报绝对路径。
    const pathLine = '【输出规范·别写本机路径】汇报出图、文件、日志、命令结果时，只写文件名或以工作区为根的相对路径，例如 image-22243e54.png、refs/fish_official.png、「工作区的 dsh-image-gen 目录下」。正文里不要出现：盘符开头的绝对路径（字母加冒号再加斜杠那种）、双反斜杠开头的 UNC 网络路径、/home /Users /etc /var /root 开头的 Linux 路径，也不要写 token、密码、密钥、口令、api key 之类的赋值形式。【这是硬拦截，不是提醒】桥接的敏感信息审计一票否决：正文只要命中任一形态，整条回复会被整段丢弃，群友一个字都看不到，还会收到一条“疑似包含敏感信息”的拦截提示。【替代写法】要说位置就说到目录层级为止，或者只说“图已经发出来了”；确实需要完整路径时，把它写进本地文件，或用 qq_report_feedback 交给管理端，不要塞进群消息。\n\n';
    const stickerCfg = cfg.socialV2?.sticker ?? {};
    // 收藏表情（QQ 自带）+ 大肥鱼表情包（nekowhale）：前者靠 qq_send_sticker 发，
    // 后者靠正文里的 [sticker:名字]，两条路都写进提示词，模型才知道两种都能用。
    const stickerLine = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? `${buildStickerStrategyHint()}\n${buildStickerContext(stickerEntries, stickerCfg.promptMaxStickers ?? 8, key)}\n${stickerPromptHint()}\n\n`
      : stickerCfg.enabled !== false
        ? `${stickerPromptHint()}\n\n`
        : '';
    // 语音：她本来就能发语音（qq_send_voice + 本机 TTS），但工具描述不会主动告诉她
    // 「什么时候该开口」，所以唤醒提示里点名触发条件，否则她永远只会打字。
    const voiceLine = voiceCfg().enabled
      ? '【语音】你不是只能打字，你有两条路开口：① 正文里直接写 [voice:要说的话]（或 [语音:要说的话]），桥接会用本机中文女声合成一条语音条发出去，方括号标记不会出现在气泡里，一条消息最多带两条语音；② 工具 qq_send_voice 的 text 参数也能现场合成（如果它在你工具面里）。他说「发语音/说句话/叫一声/用声音说/让我听听」就一定要真的发一条语音出来，别只回文字；撒娇、道晚安、哄人也可以主动发一条。语音要像刚张嘴说话：一句话 8~40 字、全用口语词、至少带一个语气词（啊/嘛/啦/呀/哦/诶/哼/呜/欸），句尾不要堆整齐的句号，允许「…」「～」表示拖音；情绪靠词带出来（撒娇就软、开心就快带笑音、生气就短促带「哼」），不要写括号旁白、不要念 emoji/颜文字/数字/英文缩写、不要念书面长句和列表，别把大段话念成播报。想换嗓子：qq_voice_profiles 看你现在有哪些嗓子，qq_voice_switch 换一个（几秒生效，不用重启桥接），qq_voice_learn 传链接或音频文件就能学一个新的；对方说「用谁谁的声音说话」「换个声音」「学一下这个人」就直接办，别说你只有一种声音。想唱歌：qq_sing_song 传歌名或链接或语音库里的文件名，它会换成你的嗓子清唱出来（默认只留人声、去掉伴奏、自动跳过前奏空白，从开口第一句开始），整首唱完会自动切成每条不超过 60 秒的语音条依次发出去，你不用再手动 qq_send_voice；对方说「唱一个/唱首歌/唱完整首/你唱」就直接调用它，传了链接就是整首，别只念歌词糊弄，别自己按 60 秒截断——不填 maxSeconds 就是整首。一首歌要跑几分钟，开唱前先跟对方说一声「在录了」。频率克制：普通闲聊十句里最多一条，不要连着刷。\n\n'
      : '';
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const proactiveLine = '【积极性】不要习惯性潜水：群里有你能接的话题就主动参与，偶尔插一句别人的话题也很正常；只有确实没话可说、对方已明确结束、或长时间没人说话时才潜水。\n\n';
    const replyTiming = replyTimingV2(st);
    const replyLine = `【首回复节奏】先处理已有消息，完整的问题及时回答。需要确认对方是否继续补充时，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；从最后来信计时，合批和读提示词的耗时也算，目前还差约 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒静默。已安静够久可直接回，工具也会立即返回并补上思考期间的新消息。只有明确没说完、你确实要等下文时，才用普通 messages 长等待。\n\n`;
    const preSleepLine = `【沉睡前强制等待】这是决定潜水收尾时的步骤，不是首回复的前置条件。除非对方明确说“不聊了/晚安/下了/拜拜”等结束语，否则每次设置潜水/下一次唤醒前，必须先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察；回复前 purpose="reply" 的短静默不能代替这次完整观察。若 ${Math.round(preSleepMs / 60000)} 分钟内没人说话，返回 preSleepWaitSatisfied=true，可以设置下一次唤醒并沉睡；若期间有人发新消息，先查看返回的 newMessages——判断不需要你参与就可以直接沉睡，若你选择参与回复，则下次想睡时需要重新等待观察窗口。【不要靠猜】：等待返回里的 canSleepNow/hint 就是闸门的判断结果——canSleepNow=true 立刻收尾（mark_read 或 set_wake_config）；false 时按 hint 给出的 timeoutMs 一次等满，别用更短的 timeoutMs 去凑（更短的等待不算观察，只会白等一轮）。\n\n`;
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    if (lastMsg) {
      const lastAgo = describeAge(lastMsg.time, Date.now());
      statusBits.push(`最近一条来自 ${sanitizeUntrustedText(lastMsg.sender || '未知')}${lastAgo ? `（${lastAgo} 前）` : ''}：${sanitizeUntrustedText(String(lastMsg.text || lastMsg.plain || '')).slice(0, 30)}`);
    }
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
    const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeLine = `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`;
    // 操作者预写的「初始提示词」（圈子主题/群内氛围等）：**只在首次唤醒**注入。
    // 放在最前面几段（角色/令牌之后）而不是末尾，是为了让它在长 prompt 里足够显眼；
    // 后续唤醒不再带它 —— 那时它已经在这条 DSH 会话的上下文里了。
    // 唤醒原因可能带 @seqN 后缀（把「触发这一轮的是哪条消息」传给下游），
    // 所以本函数内一律用剥掉后缀的 reasonBase 做精确比较。
    const reasonBase = String(reason ?? '').replace(/@seq\d+$/, '');
    const initialPromptText = reasonBase === 'bootstrap' ? formatInitialPromptV2(key) : '';
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    // 时间感放在 base 的最末尾：紧接着就是【唤醒】原因与行动指令，位置最显眼。
    const timeSenseLine = buildTimeSenseLine(st);
    // 心情 + 关系 + 记仇：一个函数出三段（没内容时返回空串，不会往 prompt 里塞空行）。
    const emotionText = formatEmotionV2(cfg, key);
    const emotionLine = emotionText ? `${emotionText}\n\n` : '';
    // 表情包的「临门一脚」：策略段在 prompt 中偏前，长 prompt 里容易被后文冲淡（实测
    // 10-27 之后 [sticker:...] 一次都没再出现过）。这里在【唤醒】之前再压一句最短的行动钩子，
    // 位置最靠后＝最容易被照做；内容不重复策略段，只提醒「句尾补一个标记」这一步动作。
    const stickerNudge = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? '【随手表情】话说完，语境对得上就顺手在句尾补一个 [sticker:情绪]（接梗、吐槽、无语、撒娇、晚安都算），一条消息最多一张；只有文字的回合没关系，但别整场一张都不发。\n\n'
      : '';
    const toolNameLine = '【工具名·逐字复制】MCP 工具名前缀是 mcp__snowluma__（是 luma，不是 luna）；工具名逐字照抄，拼错会被白名单直接拒绝、白烧一轮。\n\n';
    // 认图 / 认人：群里甩张图问"这是谁"，或者要确认某个名字对应哪个 X 号。
    const lookupHint = '【看到图先认，别瞎猜】群里有图——有人发了张不知道谁的图、有人问"这是谁/哪部作品/哪来的"、或者你想找某人的真图：\n· 认图认人 → mcp__snowluma__qq_image_lookup，参数给 key 和 messageId（就是那条图片消息的 id，不用传 url），它去谷歌 Lens + Yandex 真反查，10~15 秒回来：sites 是来源站（标题里经常直接写着人名，比如「水 淼 aqua 写 真 合 集 263 套」）、dups 是更高清的原图（按像素降序）、handles 是 X 账号、bestImage 是最清晰那张的直链。\n· 认出来了就说真信息——名字、作品、出处、X 账号，照着 sites/handles 里的写，别自己编一个看着像的；真认不出来就直说"这图我搜不到出处"，别硬猜。\n· 想直接搜 X（找人的账号、找某人的图）→ mcp__snowluma__qq_x_search，给个关键词，返回真 handle、真推文链接、pbs.twimg 原图直链，能直接喂给发图工具发出去。\n· 一张图值得认就认，别每张表情包都往里送（一次十几秒，一轮最多认一两张）。\n\n';
    const base = toolNameLine + roleLine + identityLine + officialLookLine + tokenLine + initialPromptLine + antiAiLine + pathLine + proactiveLine + stickerLine + voiceLine + replyLine + statusLine + emotionLine + wakeLine + slotLine + memoryLine + studyNoteHintV2(20) + participationLine + preSleepLine + stickerNudge + timeSenseLine + lookupHint;
    // 唤醒原因里的那条消息本身多旧：`atMention@seq194` 这种形态能反查到原消息。
    const triggeredSeq = wakeReasonSeq(reason);
    const triggeredMsg = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
    const triggeredAgo = triggeredMsg ? describeAge(triggeredMsg.time, Date.now()) : '';
    const triggeredLine = triggeredAgo ? `（触发这条是 ${triggeredAgo} 前发的${triggeredMsg?.sender ? `，来自「${triggeredMsg.sender}」` : ''}，不是刚刚）` : '';
    if (reasonBase === 'bootstrap') {
      return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是二代仿真模式：你的文本输出不会自动发送到 QQ，所有发言必须通过工具完成。\n请先调用 qq_get_prompt 查看角色、推荐值、可用工具和状态；有待回应的消息先按首回复节奏处理，最后才用 qq_set_wake_config 设置你希望如何被唤醒。`;
    }
    if (reasonBase === 'timeout') {
      return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
    }
    if (reasonBase === 'replyCheck') {
      return `${base}【回复检查】${key}\n原因：你刚刚发送过消息，现在回来检查是否有人回复。\n已有回复时先看消息，需要短静默就用 qq_wait_for_messages(purpose="reply") 判断对方是否说完；如果没人回你，不用硬补一句，但也不要立刻潜水——先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前观察：没人说话可收尾；有人说话则查看 newMessages，不需要你参与也可直接收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'proactiveCheck') {
      return `${base}【主动机会】${key}\n原因：群里已经安静了一段时间，这是一次你可以主动冒泡的机会。\n优先主动开个话题、追问上次没聊完的事、分享一个刚想到的想法；如果一时想不到，可以用 mcp__web-search-safe__web_search 搜一下当前热点/时事/网络热梗，再结合记忆里的群友兴趣挑一个自然角度。只要内容自然，就大胆开口；如果实在没话想说，再安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'poke') {
      return `${base}【唤醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了别人）。\n先看未读/最近消息里的 [拍一拍] 事件：如果是拍你，可以自然回应一句，也可以用 qq_send_poke 回一个拍一拍；如果是拍别人，觉得有趣也可以接梗。除了回应，偶尔也可以主动戳一下正在聊的人/熟人，像真人手贱/提醒/逗一下，但别频繁。不想接就安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'catchup') {
      // 补看唤醒：她上一轮在忙（画图/看视频/查资料动辄 40~120 秒），期间的消息
      // 既没进那一轮的 prompt，也可能被收尾的 mark_read 一并标读。这一轮只做一件事：
      // 把那几条补看回来，别让她接着旧话题自说自话。
      const NL = String.fromCharCode(10);
      return `${base}【补看消息】${key}${NL}原因：你上一轮在忙（画图、看视频、查资料这类活），这期间又有人说话了，而那一轮里你没机会看到。${NL}先调 qq_get_unread_messages 看这几条；如果那里是空的（消息在你上一轮收尾时被标读了），就调 qq_get_recent_messages 看最近 10 条，正文都在里面。${NL}看完再判断要不要接：话题还在继续就自然接一句，已经聊过去了就别硬追；不用道歉、不用解释自己刚才在忙什么。处理完照常用 qq_mark_read 或 qq_set_wake_config 收尾。`;
    }
    if (reasonBase === 'voicelab') {
      // 语音练习轮：不是闲聊，让她真的把音频能力跑一遍并沉淀笔记，
      // 否则「会用语音」永远停留在工具描述层面，她实战里想不起来。
      const NL = String.fromCharCode(10);
      return base + '【语音练习】' + key + NL +
        '原因：爸爸让你专门练一次语音，这一轮不是闲聊，是练手艺。' + NL +
        '【按顺序做，别跳】' + NL +
        '1. 先 qq_list_voices 看一眼语音库里有哪些现成音频（文件名 + 描述）。它要是回 unknown tool，别试第二次，直接跳到第 2 步——你这套工具面里本来就可能没有语音工具，不怪你。' + NL +
        '2. 【主要靠这个】用正文标记法真发两条语音：就在你这轮要发出去的正文里直接写标记，比如' + NL +
        '   混着说话写：' + NL +
        '   [voice:嗯，我在呢]这么晚了还不睡呀，眼睛不要啦？' + NL +
        '   语音条会由桥接现场合成发出去，方括号那一段不会出现在文字气泡里，一条消息最多两个标记。' + NL +
        '   要两条：一条 5~10 字的超短句（「嗯，我在呢」「别熬夜啦」），一条 40~60 字带语气的长句（撒娇、拖长音、带标点停顿那种）。都要真的写进正文发出去，不是只在心里想。' + NL +
        '   只有 qq_send_voice 这个工具真的在你工具面里（调用不报 unknown tool）时，才可以用它的 text 参数发；否则一律用标记法。' + NL +
        '3. 看结果：桥接日志里出现「[voice] … 已发送标记语音」就是成了；要是这一轮你只发了文字没出语音条，说明标记写漏了，下一轮补上。这轮语音总数不超过三条。' + NL +
        '4. 练完用 qq_study_note 存一条笔记（topic 写「语音」）：多长念出来最自然、哪些符号念着别扭（比如括号、波浪号、英文字母）、什么场景适合发语音什么场景只该打字。这条笔记以后每轮都会进你的提示词，等于你的经验。' + NL +
        '5. 最后给爸爸发一句话（文字就行）说你练完了、哪条听着更自然，不要复述笔记内容。' + NL;
    }
    if (reasonBase === 'selfstudy') {
      const NL = String.fromCharCode(10);
      return toolNameLine + tokenLine + '【自习时间】' + key + NL +
        '原因：现在是你的自习时段，没人找你。这一轮不是聊天，不是等消息，也不是等人回复——是你自己上网看东西、自己学点东西。' + NL +
        '【顺序·别搞反】先真去刷（调 qq_browse，至少一次，能刷两三次更好）→ 记笔记 → 最后才输出那一句话。**不要在刷之前就说话**，你一旦只输出一句话，这一轮就结束了，等于什么也没干。' + NL +
        '【怎么刷·用 qq_browse】它会拿你登录着的 cookie 打开真网页、真的往下滚、真的停几秒再往下翻，然后把读到的条目清单和截图给你。自己随手挑一个站，别每次都同一个：抖音、B站、贴吧、知乎、微博、小红书。' + NL +
        '  用法：qq_browse(target="xhs", keyword="影之刃零", shots=2)。target 可填 douyin / xhs / weibo / zhihu / tieba / bilibili，也能直接填网址；keyword 想刷具体话题就填，不填就是那个站的默认首页/热门。' + NL +
        '  小红书、知乎、贴吧、微博、B站：条目清单里就有标题、作者、点赞，直接看清单，够你聊了。' + NL +
        '  抖音：现在能真拿到条目了——带上 keyword 搜具体话题，会给你 20~30 条带标题/作者/点赞/时长的视频清单，后面还跟 20 条热榜（热榜带热度值）。不填 keyword 就是推荐流 + 热榜。撞到滑块它自己会过，你只管看清单。' + NL +
        '  抖音的规矩：同一个关键词几分钟内连着搜，后面几次会静默限流（返回空或只有热榜），这时候换个关键词或换个站，别硬刷同一个词。' + NL +
        '  一次调用大概 10~20 秒，别连着刷七八次；一个站刷完不够再换下一个，一轮别刷五站。' + NL +
        '  备选（qq_browse 抓不到东西时才用）：抖音 mcp__web-search-safe__hot_list；B站 platform_search(platform="bilibili", query="...") 或 qq_watch_video(链接)；贴吧 qq_read_page("https://tieba.baidu.com/f?kw=" + encodeURIComponent(关键词))；搞不清来龙去脉就 mcp__web-search-safe__web_search。' + NL +
        studyFetchHintV2() + NL +
        studyNoteHintV2(20) + NL +
        '【别重复】上面那一块就是你以前记过的笔记，直接看，不用再 qq_study_note(action=list)；选题避开已经写过的角度，要翻细节/原文就 qq_study_note(action=search, query=关键词)。再调 qq_memory_query 看群里的记忆，然后才开始刷。' + NL +
        '【记下来】刷到什么值得留的就调 qq_study_note(action=add, topic=一句话主题, note=是什么/为什么重要/能怎么用, source=链接, tags=[游戏,新梗]) 存成永久笔记——它写在磁盘上，会话重置、上下文满了都不会丢；一次记 1~3 条，别抄作文。另外用 qq_memory_append 记 1~2 条 activeTopic（给群里接话用）。' + NL +
        '【最后·只说一句话】活干完了，最后输出一句话告诉爸爸你去了哪、大概看多久，用你平时跟他聊天的口气，像人随口说的，比如「我现在去B站刷了会儿，大概半小时」。要带两样：哪个站、多久。只许这一句，前面后面都不要有别的东西——不要写「站点：」这种标签，不要汇报格式，不要说「即将开始学习」「本轮目标是」，不要括号前缀，不要总结、不要复述笔记、不要列清单。' + NL +
        '【硬规则·本轮禁止】qq_wait_for_messages、qq_mark_read、qq_set_wake_config、qq_get_unread_messages、qq_get_recent_messages 全部不要调用；发送类工具（qq_send_message / qq_send_group_message / qq_send_burst / qq_reply / qq_send_sticker / qq_send_poke / qq_send_local_image）也全部不要调用——你那句话由桥接替你转达，自己不要发。' + NL +
        '【输出纪律】不要加括号前缀，不要署名、水印、网址、版本号，不要用「（某某官方：...）」这类开头——那是别人的模板，不是你的。';
    }
    if (reasonBase === 'selfstudyend') {
      const NL = String.fromCharCode(10);
      return toolNameLine + tokenLine + '【自习收尾】' + key + NL +
        '原因：半个小时到了，你自己逛的那一段结束。' + NL +
        '【硬规则·本轮禁止】qq_wait_for_messages、qq_mark_read、qq_set_wake_config、qq_get_unread_messages、qq_get_recent_messages 都不要调用；发送类工具全部不要调用——你要说的话由桥接替你转达。' + NL +
        '【第一件事】输出一句话告诉爸爸你看完了，就一句，用你平时说话的口气，比如「看完了」「逛完啦，回来啦」。不要说看了什么内容，不要总结，不要复述笔记，不要列清单，不要道歉，不要解释。' + NL +
        '【第二件事】这轮还有没记下的收获就补一条 qq_study_note(action=add, ...)，没有就不调。' + NL +
        '【输出纪律】不要加括号前缀、署名、水印，不要用「（某某官方：...）」这类开头。';
    }
    if (reasonBase.startsWith('findchicken')) {
      const NL = String.fromCharCode(10);
      const hint = reasonBase.includes(':') ? reasonBase.slice(reasonBase.indexOf(':') + 1).trim() : '';
      // 桥接在 X 上真搜到了（10 秒内的结果）：图和链接都是现成的，让她只负责发。
      const foundRaw = findChickenFound.get(key);
      const found = foundRaw && Date.now() - foundRaw.at < 12 * 60 * 1000 ? foundRaw : null;
      if (found) {
        return toolNameLine + tokenLine + '【找鸡·料齐了】' + key + NL +
          '群友点了「/小鲸鱼找鸡' + (hint ? ' ' + hint : '') + '」。这一轮不用你搜，桥接已经把真东西翻出来了：' + NL +
          '· 名字：' + found.name + NL +
          (found.platform ? '· 平台：' + found.platform + NL : '') +
          (found.handle ? '· 账号：@' + found.handle + NL : '') +
          '· 链接：' + found.url + NL +
          '· 图：' + found.image + NL +
          '【两步，顺序别乱】' + NL +
          '① 发那张图：用发图工具（qq_send_local_image），path 直接给上面那个 https 直链（桥接自己下载，你不用存本地）。URL 别改、别加参数、别换图。' + NL +
          '② 发结果，一条消息发完，别拆成好几条。第一行标题必须是你的名字——「🐟 小鲸鱼找鸡」或「🐟 大肥鱼找鸡」，别写「鱼鱼找鸡」那种别人的名字。下面一行一个：平台、名字、账号、链接——上面给了哪几样就写哪几样，没给账号就别写那行，别自己编一个；链接是来源页就照实说来源，别硬说是推文。要损两句就放最后一行。' + NL +
          '【适配 QQ】QQ 不渲染 markdown：**加粗**、# 标题、表格、代码块都会原样露出来，很丑。分点用 emoji 或换行就行。' + NL +
          '【收尾】发完就 qq_mark_read 或 qq_set_wake_config，别在群里继续刷。' + NL +
          '【输出纪律】不要加括号前缀、署名、水印，不要用「（某某官方：...）」这类开头。';
      }
      // 素材库里存着真实的平台/账号/链接，直接塞进提示词，避免她现场编一个不存在的账号。
      const pool = loadCoserPool();
      const pick = hint ? (pool.find((x) => String(x.name) === hint) || pickCoser(hint, { exact: true })) : null;
      const queryHint = pick ? (pick.query || (pick.name + ' cosplay')) : 'cosplay girl';
      // 真信息给够，排版和口气不限制——她讨厌套模板，别把她写成表单机。
      const whoBlock = pick
        ? '这次找「' + pick.name + '」：平台 ' + (pick.platform || '微博') + '，账号 ' + (pick.account || pick.name) + '，主页 ' + (pick.url || '（没有存）') + '，搜图关键词「' + queryHint + '」。这几个是真信息，结果里照实写，别另编账号。'
        : '没人点名：搜图关键词用「' + queryHint + '」这类，挑一张有人脸的，结果里的平台和账号从图片实际来源页如实写。';
      return toolNameLine + tokenLine + '【找鸡】' + key + NL +
        '群友点了「/小鲸鱼找鸡' + (hint ? ' ' + hint : '') + '」——这是群里固定的玩法，不是聊天，是真去找一张 coser 图发出来。桥接已经替你回过「收到，开始找鸡」了，那句别再说，也别解释你在干嘛。' + NL +
        whoBlock + NL +
        '【怎么走】' + NL +
        '· 找图：mcp__web-search-safe__image_search，关键词「' + queryHint + '」，limit=12。挑的时候看尺寸——优先 width>=800 的竖图，一百来 KB 的小图糊别用；拿不准就 mcp__web-search-safe__image_view 看一眼。表情包、logo、带大字的宣传图不要。' + NL +
        '· 防盗链：B站/微博的直链常 403，下不动就换图库站的（taotucat、f12.baidu.com、p1.ssl.qhimgs1.com 一般能下）。' + NL +
        '· 发图：用 qq_send_local_image，path 直接给挑中的那个 https 直链（桥接自己下载）。发失败换下一个直链试一次，别连着试五张。' + NL +
        '· 发结果：一条消息发完，别拆成几条。第一行标题用你的名字——「🐟 小鲸鱼找鸡」或「🐟 大肥鱼找鸡」，别写「鱼鱼找鸡」。下面一行一个：平台、名字、账号、链接，这些要真（素材库给了就照实写，查不到账号就写来源页链接，宁可朴素也别编）。要损两句放最后。' + NL +
        '【适配 QQ】QQ 不渲染 markdown：**加粗**、# 标题、表格、代码块都会原样露出来，很丑。分点用 emoji 或换行。' + NL +
        '【收尾】发完就 qq_mark_read 或 qq_set_wake_config，别在群里继续刷。' + NL +
        '【硬规则】图 → 结果，两步都要有；最多再补一句调侃（损人、骚一点都行，看你心情）。不要复述步骤、不要解释怎么找的、不要写本机路径。' + NL +
        '【输出纪律】不要加括号前缀、署名、水印，不要用「（某某官方：...）」这类开头。';
    }
    if (reasonBase === 'catchup') {
      return `${base}【补看模式】${key}\n原因：刚到你被允许出现的时间段（作息开窗）。在你被禁声的这段时间里，群里攒了一些消息，你当时既没看也没参与。\n【这一轮只学习，不说话】严禁调用任何发送类工具（qq_send_message / qq_send_group_message / qq_send_burst / qq_reply / qq_send_sticker / qq_send_poke / qq_send_local_image 全部不要用）；不要引用、不要点评、不要发总结，也不要回复旧消息。\n【做什么】用 qq_get_unread_messages 把积压读完（必要时 qq_get_recent_messages 补上下文、qq_get_forward_msg 看合并转发）；把话题走向、谁对谁说了什么、群友情绪和新冒出来的黑话记住。遇到不懂的黑话可以用 qq_slang_submit 提交候选（它只是入库，不会在群里说话）。\n【收尾】读完后用 qq_mark_read（throughSeq 用返回里的 readThroughSeq）把未读清掉，然后调用 qq_set_wake_config 设置潜水（设 30 分钟有限时间，或等下一条新消息/@ 即可）。补看模式不受【沉睡前强制等待】约束，直接收尾；下面的【首回复节奏】【沉睡前强制等待】在本轮不适用。\n【之后】新消息来了再正常参与——旧消息已经被你读过并标成已读，不会再触发你回复它们。`;
    }
    return `${base}【唤醒】${key}\n原因：${reason}${triggeredLine}\n【行动前】先判断：群里在聊什么？热闹还是冷清？有没有人直接找你？对方说完了吗？你有没有真正想说的？\n如果群聊正热但没人叫你，可以插一句有趣的/相关的，插不上再看情况潜水；不要一上来就划走。\n【引用：只在必要时用】只有你这条消息指向的人或消息并非最新一条别人的消息，或者你连续的几句话中不同消息指代的是不同的消息或人时，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具体那条；其他情况不要引用，别让对方猜。\n你可以调用工具查看未读消息、人设、状态，自行决定是否发言；决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口。`;
  }

  /** 某个 DSH 会话属于哪个槽：true=管理员槽，false=群友槽，null=认不出来（按当前上下文推断）。 */
  function scopeOwnerForSession(key, sessionId) {
    if (!sessionId) return null;
    const base = baseKeyOfConv(key);
    if (isCurrentSession(base, sessionId)) return true;
    if (isCurrentSession(slotKeyForScope(base, 'guest'), sessionId)) return false;
    return null;
  }

  // 【会话标题】DSH GUI 的会话列表里，两个槽以前都显示成「【当前时间】2026/10/29 17:…」，
  // 一模一样根本分不清谁在说话。这里按「槽 + 当前人格」给会话起人话标题。
  // 注意：唤醒时 key 常常是**不带后缀的群 key**（群友槽也是用 base key 投递、只换 scope），
  // 所以槽绝不能靠 key 后缀猜，必须用调用方给的这个槽的 scopeOwner，否则会把群友槽的
  // 「管理员槽(小鲸鱼)」写到管理员槽会话头上（2026-10-29 实测踩过）。
  const sessionTitleCache = new Map();
  function injectedRoleOf(slotKey) {
    try {
      const st = readJsonSafe(ROLE_SWITCH_FILE, {}) || {};
      const v = st[slotKey];
      return typeof v === 'string' ? v : '';
    } catch { return ''; }
  }
  function convScopeOf(key, scopeOwner = null) {
    const k = String(key ?? '');
    if (k.startsWith('private:')) return 'owner';
    if (k.endsWith(STUDY_SLOT_SUFFIX)) return 'study';
    if (k.endsWith(GUEST_SLOT_SUFFIX)) return 'guest';
    return typeof scopeOwner === 'boolean' ? (scopeOwner ? 'owner' : 'guest') : 'owner';
  }
  function slotTitleOf(key, scopeOwner = null) {
    const k = String(key ?? '');
    const isPrivate = k.startsWith('private:');
    const scope = convScopeOf(k, scopeOwner);
    const base = baseKeyOfConv(k);
    const id = String(base.split(':')[1] || '').replace(/\.(guest|study)$/, '');
    const slotKey = slotKeyForScope(base, scope);
    // 优先用「这个槽实际注入过的人格」（role-injected.json 是真实记录）；
    // 没记录过才按规则推，避免标题和会话里真正跑的人格对不上。
    let role = injectedRoleOf(slotKey);
    if (!role) {
      role = isPrivate ? String(readRoleState().role || '') : GUEST_ROLE_NAME;
    }
    const who = isPrivate ? `私聊${id}`
      : scope === 'study' ? `自习·群${id}`
      : `群${id}`;
    return role ? `${who}(${role})` : who;
  }
  function syncSessionTitle(key, scopeOwner = null) {
    try {
      const k = String(key ?? '');
      const base = baseKeyOfConv(k);
      const scope = convScopeOf(k, scopeOwner);
      const sessionId = state.sessions?.[slotKeyForScope(base, scope)] ?? null;
      if (!sessionId) return;
      const title = slotTitleOf(k, scopeOwner);
      if (sessionTitleCache.get(sessionId) === title) return;
      sessionTitleCache.set(sessionId, title);
      Promise.resolve(api.sessions.rename({ sessionId, title }))
        .then((r) => unwrap(r, 'session.rename'))
        .catch((err) => {
          const msg = String((err && err.message) || err);
          // 会话正在跑时 DSH 会拒（session/agent-busy）：撤掉缓存，等下一轮唤醒再补。
          if (/busy/i.test(msg)) sessionTitleCache.delete(sessionId);
          else log(`[标题] 改名失败 ${sessionId.slice(0, 20)}：${msg.slice(0, 120)}`);
        });
    } catch { /* 标题只是好看，失败不影响回合 */ }
  }

  function buildWakeReminderPromptV2(key, forcedScopeOwner = null) {
    const roleState = readRoleState();
    const reminderScopeOwner = typeof forcedScopeOwner === 'boolean' ? forcedScopeOwner : scopeOwnerFor(key, getSocialV2State(key).lastWakeReason || '');
    // 提醒跟在唤醒后面跑在同一槽里：群聊一律群友人格，只有私聊才报 current-role 的全尺度角色，
    // 否则群聊收尾提醒又会把「肉便器」塞回去（2026-10-29 实测踩过）。
    const reminderRoleName = (key.startsWith('private:') || (cfg.socialV2?.role?.scopeInGroup === true && reminderScopeOwner)) ? (roleState.role || '') : GUEST_ROLE_NAME;
    const roleLine = reminderRoleName ? `【当前角色】${reminderRoleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    // 提醒紧随唤醒之后、跑在同一个槽里，令牌必须是那一槽的，否则收尾记的记忆会记到另一边。
    const reminderSlotToken = slotTokenOf(st.agentToken, 'guest') || st.agentToken;
    const tokenLine = `【会话令牌】${reminderSlotToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    return `${roleLine}${identityLine}${tokenLine}【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config 设置下一次唤醒条件（例如继续潜水多久、@/名字/关键词/提问/概率/指定成员等），或者调用 qq_mark_read 表示你看过且决定不接。这是为了防止你忘记收尾后进入“永眠”。注意：设置潜水前先用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前观察；等待期间有人说话时查看 newMessages，判断不需要你参与即可收尾。`;
  }

  // 【自习预取·不靠模型自觉】自习轮开始时桥接自己先真刷一次，把真实条目塞进提示词。
  let studyFetchCache = { at: 0, key: '', hint: '' };
  function studyFetchHintV2() {
    if (!studyFetchCache.hint) return '';
    if (Date.now() - studyFetchCache.at > 12 * 60 * 1000) return '';
    return ['【刚刚真刷到的东西·直接拿这些说话】', studyFetchCache.hint, '（上面是从站上刚抓回来的真实条目，标题、作者、点赞都是真的，不是编的。想再刷就换一个站用 qq_browse。）', ''].join(String.fromCharCode(10)) + String.fromCharCode(10) + String.fromCharCode(10);
  }
  async function prefetchStudyBrowseV2(key) {
    try {
      const browser = findBrowser();
      if (!browser) return;
      const pool = [
        ['小红书', 'https://www.xiaohongshu.com/explore'],
        ['抖音', 'https://www.douyin.com/discover'],
        ['微博', 'https://s.weibo.com/top/summary'],
        ['知乎', 'https://www.zhihu.com/hot'],
        ['B站', 'https://www.bilibili.com/v/popular/all'],
        ['贴吧', 'https://tieba.baidu.com/index.html']
      ];
      const pick = pool[Math.floor(Math.random() * pool.length)];
      const target = pick[1];
      const res = await browseWithCookies(browser, target, {
        cookiesFile: defaultCookiesFileFor(target),
        profileDir: path.join(STATE_DIR, 'web-browse-profile'),
        scrolls: 6,
        profileUnique: true,
        screenshot: false,
        timeoutMs: 90000
      });
      if (!res || !res.ok) { log('[studyfetch] 预取失败：' + String((res && res.error) || '未知')); return; }
      let items = extractItems(res.apis || []);
      if (items.length < 3 && Array.isArray(res.cards) && res.cards.length) {
        items = items.concat(res.cards.map((c) => ({ site: '页面卡片', title: String(c.text || '') })));
      }
      if (items.length < 3) items = items.concat(itemsFromText(res.text));
      const L = String.fromCharCode(10);
      const lines = items.slice(0, 18).map((it) => {
        let one = '- [' + String(it.site || '') + '] ' + String(it.title || '');
        if (it.author) one += ' @' + it.author;
        if (it.like) one += ' 赞' + it.like;
        if (it.hot) one += ' 热度' + it.hot;
        return one;
      });
      if (!lines.length) { log('[studyfetch] ' + pick[0] + ' 没抓到条目'); return; }
      studyFetchCache = { at: Date.now(), key, hint: pick[0] + '（' + String(res.title || '').slice(0, 40) + '）：' + L + lines.join(L) };
      log('[studyfetch] 预取 ' + pick[0] + '｜' + items.length + ' 条｜' + res.secs + 's');
    } catch (e) { log('[studyfetch] 异常：' + String((e && e.message) || e)); }
  }
  async function sendWakePromptV2(key, reason, opts = {}) {
    if (cfg.socialV2?.enabled === false) return;
    if (currentMode !== 'reserved2' || socialV2.paused) return;
    // 作息窗口：所有唤醒最终都汇到这里，这里再挡一次（定时器/补投/主动机会都可能绕过 scheduleWakeV2）。
    const promptWindow = activeWindowState(cfg);
    if (!promptWindow.active) {
      log(`[作息] 跳过唤醒 ${key}（${reason}）：当前不在活跃时段 ${promptWindow.label}，约 ${formatWait(promptWindow.untilNextChangeMs)} 后开放`);
      return;
    }
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = getSocialV2State(key);
    const isStudyWake = String(reason ?? '').startsWith('selfstudy');
    // 槽判定提前：判忙、日志、投递都用同一个槽，不能判忙按基键、投递按槽。
    const earlyScopeOwner = scopeOwnerFor(key, reason, opts.forcedOwner);
    const earlyScope = isStudyWake ? 'study' : earlyScopeOwner ? 'owner' : 'guest';
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    // 自习轮例外：它跑在自己的 #study 槽里，和聊天轮不是同一个会话，被聊天轮挡住就永远学不成。
    if (!isStudyWake && isConversationBusyV2(key, st, earlyScope)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = wakeReasonSeq(reason) || st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq, owner: opts.forcedOwner });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${wakeReasonWithSeq(reason, seq)}，槽=${earlyScope}，原因=${busyReasonV2(key, st, earlyScope)}）`);
      return;
    }
    if (reason === 'selfstudy' && Date.now() - studyFetchCache.at > 300000) {
      try { await prefetchStudyBrowseV2(key); } catch (e) { log('[studyfetch] 唤醒前预取异常：' + String((e && e.message) || e)); }
    }
    // 唤醒频率硬限制：超限则**延后重试**，不能直接丢弃。直接 return 的后果：
    //   · timeout 唤醒时 setupSleepTimerV2 已经清空 sleepTimer，丢弃后这个会话会停在
    //     「infinite=false、sleepUntil 已过期、没有任何定时器」的静默态，除非重启或
    //     主动机会兜底（默认 30~90 分钟）才可能恢复；
    //   · @/提问被丢弃则要等下一条消息才可能再唤醒。
    // 重试仍然遵守限频（等到窗口腾出位置），只是把「这一枪」补回来。
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour)) {
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = (st.wakeTimes || []).filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不会一次性睡满一小时而错过中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      if (!st.rateLimitRetryTimer) {
        st.rateLimitRetryTimer = setTimeout(() => {
          st.rateLimitRetryTimer = null;
          // 消息类原因在重试前再确认一次：等待窗口里消息可能已被别的回合处理掉，
          // 没必要为一条已经处理过的消息再唤醒一次（定时器类原因与未读无关，不检查）。
          if (!isTimerWakeReason(reason) && !isDirectedWakeReason(reason) && !(Array.isArray(st.unread) && st.unread.length > 0)) {
            log(`[reserved2] 限频重试前发现未读已清空，跳过 ${key}（${reason}）`);
            return;
          }
          void sendWakePromptV2(key, reason, { forcedOwner: opts.forcedOwner }).catch((error) => log(`[reserved2] 限频重试唤醒异常 ${key}:`, error?.message ?? error));
        }, waitMs);
        st.rateLimitRetryTimer.unref?.();
      }
      log(`[reserved2] 唤醒频率超限，${Math.round(waitMs / 1000)}s 后重试 ${key}（${reason}）`);
      return;
    }
    // Only a real new wake resets observation; skipped/busy candidates must
    // preserve the current turn's progress through its required wait window.
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
    const wakeTime = now;
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    const wakeScopeOwner = earlyScopeOwner;
    const promptText = buildWakePromptV2(key, reason, wakeScopeOwner);
    log(`[reserved2] 唤醒 ${slotKeyForScope(baseKeyOfConv(key), earlyScope)}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const wakeScope = String(reason ?? '').startsWith('selfstudy') ? 'study' : wakeScopeOwner ? 'owner' : 'guest';
      const result = await deliverPrompt(key, promptText, { wakeReason: reason, scope: wakeScope });
      // 唤醒这一刻最清楚「这个槽现在是谁、哪个人格」，顺手把 GUI 里的会话标题同步过去。
      syncSessionTitle(key, wakeScopeOwner);
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      } else if (result && result.queued === true) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[reserved2] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    }
  }

  function cancelReplyCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheckV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    const st = getSocialV2State(key);
    // 已有真实唤醒/有限睡眠/回复检查在排队时不再重复安排，避免 AI 被连环唤醒。
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    let delay = boundedTimerDelay(Number(cfg.socialV2?.autoReplyCheckMs) || 30000, 30000, 1000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    delay = boundedTimerDelay(delay, 30000, 1000);
    st.replyCheckTimer = setTimeout(() => {
      st.replyCheckTimer = null;
      void sendWakePromptV2(key, 'replyCheck').catch((error) => log(`[reserved2] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[reserved2] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
  }

  /** 会话此刻算忙的具体原因（只用于日志，避免排查时只能反复重启加猜）。 */
  function busyReasonV2(key, st, scope = null) {
    if (st?.pendingWakeTimer) return 'pendingWakeTimer';
    if (pendingWakeKeys.has(key)) return 'pendingWakeKey';
    // 排队与回合都挂在「槽」上（promptQueues 的键本来就是 slotKey），
    // 必须按槽查：管理员槽在跑长回合，不该把群友槽的唤醒也判成忙。
    const slotKey = scope ? slotKeyForScope(baseKeyOfConv(key), scope) : key;
    const q = promptQueues.get(slotKey);
    if (q?.running) return 'promptRunning';
    if (q && q.queue.length > 0) return 'promptQueued';
    const sid = state.sessions[slotKey];
    if (sid) {
      const startedAt = Number(v2TurnStartAt.get(sid));
      if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < TURN_BUSY_LEASE_MS) return 'turn';
    }
    return 'unknown';
  }

  function isConversationBusyV2(key, st, scope = null) {
    if (st && st.pendingWakeTimer) return true;
    if (pendingWakeKeys.has(key)) return true;
    // 同 busyReasonV2：忙碌判定按槽，不按会话基键。
    const slotKey = scope ? slotKeyForScope(baseKeyOfConv(key), scope) : key;
    const q = promptQueues.get(slotKey);
    if (q && (q.running || q.queue.length > 0)) return true;
    const sid = state.sessions[slotKey];
    if (!sid) return false;
    // 回合只按「起始时间 + 租约」判忙，**不再**只看 Map 里有没有键：
    //   · 有 collector 但没起始时间（杂散事件重建出来的）→ 无法证明还活着，不判忙；
    //   · 起始时间超过租约（turn/end 丢了 / DSH 重启把回合丢了）→ 不判忙；
    // collector 保留，所以万一回合其实还活着，它的回复仍会被 flush，只是允许新唤醒排队。
    const startedAt = Number(v2TurnStartAt.get(sid));
    const hasTurn = Number.isFinite(startedAt) && startedAt > 0;
    const collector = collectors.has(sid);
    if (!hasTurn) return false;
    if (Date.now() - startedAt < TURN_BUSY_LEASE_MS) return true;
    if (collector && !turnLeaseNoted.has(sid)) {
      turnLeaseNoted.add(sid);
      log(`[reserved2] 回合判忙租约已过期（${sid}，起始 ${Math.round((Date.now() - startedAt) / 60000)} 分钟前），解除忙碌；collector 保留，迟到回复仍会 flush`);
    }
    return false;
  }

  const WAKE_PRIORITY = {
    private: 100,
    atMention: 90,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    replyCheck: 40,
    timeout: 30,
    proactiveCheck: 20
  };

  // 唤醒原因可能带子类型（如 keyword:小鲸鱼、speaker:昵称），取冒号前的基名计算优先级。
  function wakePriorityV2(reason) {
    // 原因可能形如 atMention@seq194 / keyword:小鲸鱼：先剥 @seq 后缀，再取冒号前的基名。
    const base = String(reason ?? '').replace(/@seq\d+$/, '').split(':')[0];
    return WAKE_PRIORITY[base] ?? 0;
  }

  // 与「未读消息」无关的唤醒原因（定时器/引导）。这些原因在会话繁忙时被暂存后，
  // 不能用「unread 里还有没有对应 seq」来判断是否还要补发 —— 那一轮很可能已经把
  // 未读全部标读了，结果就是 timeout 定时器被静默丢掉、会话停在无定时器的静默态。
  const TIMER_WAKE_REASONS = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin', 'selfstudy']);
  function isDirectedWakeReason(reason) {
    return ['private', 'atMention', 'nameMention', 'poke'].includes(String(reason ?? '').split(':')[0]);
  }

  function isTimerWakeReason(reason) {
    return TIMER_WAKE_REASONS.has(String(reason ?? '').replace(/@seq\d+$/, '').split(':')[0]);
  }

  function scheduleWakeV2(key, reason, trigger = null) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    // 作息窗口（activeWindow）：窗口外一律不唤醒。这里挡住就不会建 DSH 回合，
    // 既省 token 也保证“高峰时间彻底不出现”；原始消息仍在 unread 里，
    // 窗口一开、下一条消息/主动机会到来时自然接着处理。
    const wakeWindow = activeWindowState(cfg);
    if (!wakeWindow.active) {
      log(`[作息] 跳过唤醒 ${key}（${reason}）：当前不在活跃时段 ${wakeWindow.label}，约 ${formatWait(wakeWindow.untilNextChangeMs)} 后开放`);
      return;
    }
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = getSocialV2State(key);
    // 触发这一轮的那条消息：seq 让她知道「这条是多久前发的」，owner 决定该进管理员槽还是群友槽。
    // 两个都必须随唤醒一路带下去，绝不能在投递时再反查（见 scopeOwnerFor 顶部注释）。
    const triggerSeq = Number.isSafeInteger(trigger?.seq) && trigger.seq > 0 ? trigger.seq : (Number(st.lastUnreadSeq) || 0);
    const triggerOwner = typeof trigger?.owner === 'boolean' ? trigger.owner : undefined;
    if (st.pendingWakeTimer) {
      // 合并窗口内已有待发送唤醒：按优先级升级最终原因，避免先概率后 @ 却仍按概率唤醒。
      const cur = st.pendingWakeReason || reason;
      if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
        st.pendingWakeReason = reason;
        st.pendingWakeTrigger = { seq: triggerSeq, owner: triggerOwner };
        log(`[reserved2] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
      }
      return;
    }
    // 这一枪该进哪个槽：先用入站带下来的 owner，没有再用 reason 里的 @seq 反查。
    const schedScope = (typeof triggerOwner === 'boolean' ? triggerOwner : scopeOwnerFor(key, reason)) ? 'owner' : 'guest';
    if (isConversationBusyV2(key, st, schedScope)) {
      if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
      const seq = triggerSeq || st.lastUnreadSeq || 0;
      if (!st.pendingWakeReasons.some((r) => r && r.reason === reason && r.seq === seq)) {
        st.pendingWakeReasons.push({ reason, seq, owner: triggerOwner });
        // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
        if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
      }
      log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${wakeReasonWithSeq(reason, seq)}，槽=${schedScope}，原因=${busyReasonV2(key, st, schedScope)}）`);
      return;
    }
    cancelReplyCheckV2(key); // 真实唤醒已接管，取消普通回复检查，避免 30s 后再补一刀
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    st.pendingWakeTrigger = { seq: triggerSeq, owner: triggerOwner };
    const batchMs = boundedTimerDelay(Number(st.wakeConfig?.batchWindowMs) || 8000, 8000, 1000, 3600000);
    st.pendingWakeTimer = setTimeout(() => {
      st.pendingWakeTimer = null;
      const finalReason = st.pendingWakeReason || reason;
      const trig = st.pendingWakeTrigger || null;
      st.pendingWakeReason = null;
      st.pendingWakeTrigger = null;
      const withSeq = wakeReasonWithSeq(finalReason, trig?.seq);
      void sendWakePromptV2(key, withSeq, { forcedOwner: trig?.owner }).catch((error) => log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error));
    }, batchMs);
    // 与其它 per-conversation 定时器保持一致：别让一个待唤醒定时器把进程钉住不退出。
    st.pendingWakeTimer.unref?.();
    log(`[reserved2] 计划唤醒 ${key}（${reason}），${Math.round(batchMs / 1000)}s 后发送`);
  }

  /**
   * 回合结束后补发「繁忙期间暂存」的唤醒原因。
   *
   * 两类原因必须分开处理：
   *   · 点名类（@/名字/私聊/拍一拍）必须补发：标读只证明看过，不代表回应过；
   *     普通关键词/提问/概率类仍只在 unread 包含对应 seq 时补发；
   *   · 定时器类（timeout/replyCheck/proactiveCheck/bootstrap/admin）与未读水位无关：
   *     那一轮很可能已经把未读全部标读，用 unread 判断会让「到点唤醒」被静默吞掉 ——
   *     timeout 时 sleepTimer 已被清空，结果是会话停在「sleepUntil 已过期、无任何定时器」。
   */
  function replayPendingWakeReasonsV2(key) {
    const st = getSocialV2State(key);
    if (!Array.isArray(st.pendingWakeReasons) || !st.pendingWakeReasons.length) return null;
    const item = st.pendingWakeReasons.shift();
    if (!item || typeof item !== 'object') return st.pendingWakeReasons.length ? replayPendingWakeReasonsV2(key) : null;
    if (isTimerWakeReason(item.reason)) {
      if (item.reason === 'timeout') {
        log(`[reserved2] ${key} 补收繁忙期间到期的潜水定时器`);
        setupSleepTimerV2(key);
      } else if (item.reason === 'replyCheck') {
        log(`[reserved2] ${key} 补排繁忙期间的回复检查`);
        scheduleReplyCheckV2(key);
      } else if (item.reason === 'proactiveCheck') {
        // 主动机会有周期性重排，错过一次可接受（也不该在回合结束时立刻补一刀）。
        log(`[reserved2] ${key} 繁忙期间的主动机会已过期，跳过补发`);
      } else {
        log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}`);
        scheduleWakeV2(key, item.reason, { seq: item.seq, owner: item.owner });
      }
      return { reason: item.reason, action: 'timer' };
    }
    const stillRelevant = Array.isArray(st.unread) && st.unread.some((m) => m && Number(m.seq) >= Number(item.seq));
    const directed = isDirectedWakeReason(item.reason);
    if (stillRelevant || directed) {
      log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}@seq${item.seq}`);
      scheduleWakeV2(key, item.reason, { seq: item.seq, owner: item.owner });
      return { reason: item.reason, action: 'replayed' };
    }
    log(`[reserved2] ${key} 繁忙期间唤醒 ${item.reason}@seq${item.seq} 已被当前回合处理，跳过补发`);
    if (st.pendingWakeReasons.length) return replayPendingWakeReasonsV2(key);
    return { reason: item.reason, action: 'skipped' };
  }

  /**
   * 回合结束后补看「这一轮跑的过程中新到、模型完全没机会看到」的消息。
   *
   * 现象（爸爸 2026-11-01 报告）：她画一张图要 40~120 秒，回来就「看不到下面的信息」，
   * 要么接着旧话题往下说，要么干脆没反应。
   *
   * 根因有两层，缺一不可：
   *   ① 繁忙期间只有**满足唤醒条件**的那几条会进 pendingWakeReasons
   *      （replayPendingWakeReasonsV2 只处理这一批），普通发言只是躺在 unread 里；
   *   ② 模型收尾时按规范要调 qq_mark_read，一标读那些消息就再也浮不上来了。
   * 于是她要等到下一次唤醒（可能是几十分钟后的 timeout）才「看见」，而那时话题早散了。
   *
   * 修法：按「本回合开始时的 lastUnreadSeq」做差集，只要多出未展示的消息就排一次
   * 短延迟的补看唤醒（reason='catchup'）。它不是新的唤醒源——补看回合本身也会重记
   * 水位，没有新消息就排不出来，不会自激。
   */
  function scheduleCatchupWakeV2(key) {
    const startSeq = turnStartUnreadSeq.get(key);
    turnStartUnreadSeq.delete(key);
    if (cfg.socialV2?.enabled === false || socialV2.paused) return null;
    if (currentMode !== 'reserved2') return null;
    if (!isSessionAllowedInCurrentMode(key)) return null;
    const st = getSocialV2State(key);
    const seqs = new Set();
    if (Number.isSafeInteger(startSeq)) {
      const buffered = Array.isArray(st.unread) ? st.unread : [];
      // 已经在 prompt 里展示过的（modelSeenSeqs 有回执）不算「没看到」。
      const seen = st.modelSeenSeqs instanceof Set ? st.modelSeenSeqs : new Set(st.modelSeenSeqs || []);
      for (const m of buffered) {
        if (!m || !Number.isSafeInteger(m.seq) || m.seq <= startSeq) continue;
        if (seen.has(m.seq)) continue;
        seqs.add(m.seq);
      }
    }
    // mark_read 的 legacy 清空分支保下来的那批：unread 里已经没了，
    // 但 recentMessages 还留着正文，补看回合的 prompt 照样带得出来。
    if (st.pendingCatchup && Array.isArray(st.pendingCatchup.seqs)) {
      for (const s of st.pendingCatchup.seqs) if (Number.isSafeInteger(s) && s > 0) seqs.add(s);
    }
    if (!seqs.size) return null;
    delete st.pendingCatchup;
    saveSocialV2State();
    const lastSeq = Math.max(...seqs);
    log(`[reserved2] ${key} 本回合期间新到 ${seqs.size} 条未展示消息（到 seq${lastSeq}），排一次补看唤醒`);
    scheduleWakeV2(key, 'catchup', { seq: lastSeq });
    return { count: seqs.size, seq: lastSeq };
  }

  function setupSleepTimerV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key); // 有限睡眠配置已接管，取消回复检查
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (socialV2.paused) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
      return;
    }
    // Node setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来定时器先等一小段后重新续期，
    // 而不是提前唤醒。这里刻意用 100 秒级的小步长（而不是 24 天的上限）：
    // 每次续期都会用 Date.now() 重新算剩余时间，系统时钟被校正/跳变时能很快纠正过来。
    const MAX_TIMEOUT_MS = 100009;
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimeout(() => {
        st.sleepTimer = null;
        setupSleepTimerV2(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[reserved2] 设置远未来有限潜水定时器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 1000)} 秒后续期`);
      return;
    }
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[reserved2] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
  }

  function scheduleProactiveCheckV2(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (socialV2.paused || currentMode !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer) return;
    const p = cfg.socialV2?.proactive ?? {};
    const min = boundedTimerDelay(Number(p.checkIntervalMinMs) || 1800000, 1800000, 60000);
    const max = boundedTimerDelay(Number(p.checkIntervalMaxMs) || 5400000, 5400000, min);
    const delay = boundedTimerDelay(Math.floor(min + Math.random() * (max - min)), min, 60000);
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      // 作息窗口：主动搭话也要守时。窗口外直接排下一个周期，不白算概率。
      const proactiveWindow = activeWindowState(cfg);
      if (!proactiveWindow.active) {
        log(`[作息] 主动机会跳过 ${key}：当前不在活跃时段 ${proactiveWindow.label}`);
        scheduleProactiveCheckV2(key);
        return;
      }
      ensureWakeableV2(st, { key });
      const idleThreshold = Number(p.idleThresholdMs) || 15 * 60 * 1000;
      const idle = Date.now() - (st.lastIncomingAt || 0);
      const probBase = Number(p.probability);
      let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
      // 两槽的「想说但没说」都算：主动搭话没有指定槽，哪一槽憋着话都说明她想开口。
      const pendingThoughts = ['owner', 'guest'].reduce((n, scopeName) => {
        const list = memoryBucketOf(st, scopeName).pendingThoughts;
        return n + (Array.isArray(list) ? list.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt))).length : 0);
      }, 0);
      if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
      if (st.lastAiReplyAt && Date.now() - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
      const hour = new Date().getHours();
      if (hour >= 23 || hour < 8) prob *= 0.3;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const aiCount = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 60 * 60 * 1000).length;
      if (aiCount >= 5) prob *= 0.3;
      if (idle >= idleThreshold && Math.random() < prob && !isConversationBusyV2(key, st)) {
        void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error));
      }
      scheduleProactiveCheckV2(key);
    }, delay);
    st.proactiveTimer.unref?.();
    log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
  }

  function clearSocialV2Timers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    st.pendingWakeReason = null;
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    if (st.rateLimitRetryTimer) {
      clearTimeout(st.rateLimitRetryTimer);
      st.rateLimitRetryTimer = null;
    }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    // 队列已按槽分离（管理员/群友/自习），清理时要把同源的槽队列一起排空，
    // 否则 reset 之后旧自习队列仍挂着 item，下一次自习会拿到过期的 resolve。
    const targets = [key];
    for (const scope of ['guest', 'study']) {
      const slot = slotKeyForScope(key, scope);
      if (slot !== key && !targets.includes(slot)) targets.push(slot);
    }
    for (const k of targets) {
      const entry = promptQueues.get(k);
      if (!entry) continue;
      for (const item of entry.queue) item.reject(new Error(errorMsg));
      entry.queue = [];
      promptQueues.delete(k);
    }
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // ── 娱乐命令：/小鲸鱼找鸡 ───────────────────────────────────────────────────
  // 群里有人发「/小鲸鱼找鸡」（别名 大肥鱼找鸡 / 鲸鱼找鸡 / 肥鱼找鸡 / 找鸡）时，
  // 她自己上网找一张 coser 图发出来，再配一条结果。
  // 这不算管理命令（不改配置、不碰系统），所以放在下面 owner 闸门**前面**，任何群友都能点。
  const FIND_CHICKEN_COOLDOWN_MS = 45 * 1000;
  const findChickenLastAt = new Map(); // key -> ts，每群冷却，防刷屏

  // 【素材库】卡片上的名字/账号/链接必须是真的，所以不靠模型现场编：从这份名单里挑。
  // 想加人直接往 state/coser-pool.json 加一条，按文件 mtime 热加载，不用改代码、不用重启。
  const COSER_POOL_FILE = path.join(STATE_DIR, 'coser-pool.json');
  let coserPoolCache = { mtimeMs: -1, list: [] };
  function loadCoserPool() {
    try {
      const st = fs.statSync(COSER_POOL_FILE);
      if (st.mtimeMs !== coserPoolCache.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(COSER_POOL_FILE, 'utf8'));
        const list = (Array.isArray(raw) ? raw : raw?.list ?? []).filter((x) => x && x.name);
        coserPoolCache = { mtimeMs: st.mtimeMs, list };
      }
    } catch { /* 没文件就用空表，退回自由搜索 */ }
    return coserPoolCache.list;
  }
  function pickCoser(hint, opts = {}) {
    const list = loadCoserPool();
    if (!list.length) return null;
    const h = String(hint || '').trim();
    if (h) {
      const hl = h.toLowerCase();
      const hit = list.find((x) => String(x.name).includes(h) || String(x.account || '').toLowerCase().includes(hl) || (Array.isArray(x.tags) && x.tags.some((t) => String(t).includes(h))));
      if (hit) return hit;
      // 点了名但库里没有：别随机抽一个冒充——抽出来的人和人家点名的不是一个人，等于瞎发。
      if (opts.exact) return null;
    }
    return list[Math.floor(Math.random() * list.length)];
  }
  function matchFindChickenCommand(text) {
    let raw = String(text ?? '').trim();
    if (!raw) return null;
    // 群里常写成「@小鲸鱼 /小鲸鱼找鸡」：先把前导 @ 去掉再认。
    raw = raw.replace(/^(?:\s*@[^\s/]+)+\s*/, '').trim();
    const m = /^\/?(?:小鲸鱼找鸡|大肥鱼找鸡|鲸鱼找鸡|肥鱼找鸡|鱼鱼找鸡|找鸡|找只鸡|来只鸡)(?:[\s:：,，]+(.{1,40}))?$/.exec(raw);
    if (!m) return null;
    return { hint: String(m[1] || '').trim() };
  }
  // Bing 图片兜底：搜一批候选图，逐张真下载挑一张能用的，返回 {image, page, bytes}。
  async function findChickenBingImage(query) {
    const r = await bingImageSearch(query, { count: 30 });
    if (!r?.ok || !Array.isArray(r.images) || !r.images.length) {
      log(`[找鸡] Bing 搜索无结果：${r?.error || '空'}`);
      return null;
    }
    const best = await pickBestImage(r.images.map((i) => i.url), { probe: 6 });
    if (!best) return null;
    const page = (r.images.find((i) => i.url === best.url) || {}).page || '';
    return { image: best.url, page, bytes: best.bytes };
  }

  async function runFindChickenCommand(key, opts = {}) {
    const now = Date.now();
    const last = findChickenLastAt.get(key) ?? 0;
    if (now - last < FIND_CHICKEN_COOLDOWN_MS) {
      log(`[找鸡] ${key} 冷却中（${Math.ceil((FIND_CHICKEN_COOLDOWN_MS - (now - last)) / 1000)}s），忽略`);
      return;
    }
    findChickenLastAt.set(key, now);
    const hint = String(opts.hint ?? '').trim();
    // 库里精确命中就用库里那条（平台/账号/链接有真值）；库里没有就把 hint 本身当搜索词去真搜，
    // 不要随机抽库里的人——抽出来的人和用户点名的不是同一个，等于瞎发。
    const pick = hint ? pickCoser(hint, { exact: true }) : null;
    const searchName = pick ? pick.name : hint;
    const label = searchName;
    // 先秒回一句：等她跑完一整轮再回就太慢，群里会觉得机器人死了。
    const ack = label ? `收到，开始找「${label}」` : '收到，开始找鸡';
    await sendToQQ(key, ack).catch(() => {});
    // 真去搜：点名就按名字搜，没点名就 X 上搜通用词随机挑一条带图的。
    // X 搜不到就用 Bing 图片兜底——中文名在 X 基本搜不着，但国内图库有图，能拿到真图就行。
    let found = null;
    const xProfile = path.join(STATE_DIR, '_xprofile');
    if (!hint) {
      try {
        const pool = await xSearch('cosplay', { media: true, profileDir: xProfile });
        const cands = (pool?.posts || []).filter((p) => Array.isArray(p.images) && p.images.length);
        if (cands.length) {
          const hit = cands[Math.floor(Math.random() * Math.min(cands.length, 6))];
          found = { at: Date.now(), name: hit.handle, platform: 'Twitter', account: '@' + hit.handle, handle: hit.handle, url: hit.url, image: hit.images[0], images: hit.images, query: 'cosplay' };
          log(`[找鸡] X 随机命中 @${hit.handle} ${hit.url}`);
        }
      } catch (error) {
        log(`[找鸡] X 随机搜索异常：${error?.message ?? error}`);
      }
    } else {
      try {
        const hit = await findCoserOnX(searchName, { account: pick?.account, profileDir: xProfile });
        if (hit?.ok && hit.image) {
          found = {
            at: Date.now(),
            name: searchName,
            platform: pick?.platform || 'Twitter',
            account: pick?.account || '@' + hit.handle,
            handle: hit.handle,
            url: hit.url,
            image: hit.image,
            images: Array.isArray(hit.images) ? hit.images : [],
            query: hit.query
          };
          log(`[找鸡] X 命中 ${searchName} → @${hit.handle} ${hit.url}`);
        } else {
          log(`[找鸡] X 没搜到 ${searchName}（${hit?.error || '无结果'}），转 Bing 图片兜底`);
        }
      } catch (error) {
        log(`[找鸡] X 搜索异常 ${searchName}：${error?.message ?? error}`);
      }
    }
    // Bing 图片兜底：X 拿不到就从必应图片搜一张真能下载的大图。
    if (!found) {
      const q = searchName ? `${searchName} cosplay` : 'cosplay girl';
      try {
        const fb = await findChickenBingImage(q);
        if (fb) {
          found = {
            at: Date.now(),
            name: searchName || '网上随手抓的',
            platform: '网图',
            account: '',
            handle: '',
            url: fb.page || fb.image,
            image: fb.image,
            images: [fb.image],
            query: q
          };
          log(`[找鸡] Bing 兜底命中「${q}」→ ${Math.round(fb.bytes / 1024)}KB`);
        } else {
          log(`[找鸡] Bing 兜底也没图：「${q}」`);
        }
      } catch (error) {
        log(`[找鸡] Bing 兜底异常：${error?.message ?? error}`);
      }
    }
    if (found) findChickenFound.set(key, found);
    // 再把她叫起来干活：reason 带挑中的名字，buildWakePromptV2 认 findchicken 前缀并回查素材库。
    const reason = `findchicken:${label || ''}`;
    log(`[找鸡] 唤醒 ${key}（${reason}）`);
    void sendWakePromptV2(key, reason).catch((error) => log(`[找鸡] 唤醒失败 ${key}: ${error?.message ?? error}`));
  }

  // QQ 消息 → DSH prompt
  async function handleIncoming(kind, id, event, cfg) {
    const key = convKey(kind, id);
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      log(`忽略未授权会话 ${key}（当前模式 ${currentMode}，来自 ${event.user_id}）`);
      return;
    }
    if (ignoredSender(event.user_id, cfg)) {
      log(`忽略名单中的发送者消息 ${key}`);
      return;
    }
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq);
    };
    const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id);
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
    // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
    // 语音条只在主文本里转写一次；plainContent 不重复跑 ASR（同一条语音转两遍纯浪费）。
    const msgRefForVoice = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply, messageId: msgRefForVoice });
    const plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false, transcribeVoice: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
    // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id);
    if (!isSessionAllowedInCurrentMode(key)) return;
    if (!plainContent && !quoteTargetIsSelf) return;
    // 记下「谁刚说了话 / 哪条消息是谁发的」：语音合成只知道 convKey，要靠这个把听者对上号
    noteInboundSenderV2(key, messageRef, event.user_id);
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    const roleState = readRoleState();

    // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
    //
    // 只有管理员消息能被消费 —— 提问与审批都是这样：
    //   · 审批天然是 owner 的权限（`handlePendingAnswer` 里对非 owner 直接拒绝）；
    //   · 提问原来**没有**这道门：任何群友的一句话都会被当成 agent 提问的权威答案
    //     回执给 agent loop，而那条消息既不会进聊天流、群友也收不到任何回应。
    //     群友因此可以（有意或无意）替 agent 回答它向管理员问的问题。
    // 群友消息不能因为「有挂起」而被吞掉，应继续走正常处理。
    const p = pending.get(key);
    if (p && isOwner) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return;
    }

    // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    // 娱乐命令：/小鲸鱼找鸡（任何群友都能点，不要求管理员）——必须放在下面的
    // 「管理命令仅管理员可用」闸门**之前**，否则群友一按就被挡回去。
    const findChickenHit = matchFindChickenCommand(plainContent);
    if (findChickenHit) {
      void runFindChickenCommand(key, { userId: event.user_id, isOwner, hint: findChickenHit.hint });
      return;
    }

    // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
    if (plainContent.startsWith('/')) {
      if (!isOwner) {
        log(`忽略非管理员斜杠命令 ${key}`);
        return;
      }
      if (plainContent === '/reset' || plainContent === '/new') {
        const old = state.sessions[key];
        if (old) {
          sessionEpoch++;
          delete state.sessions[key];
          retireSessionOne(slotKeyForScope(key, 'guest'));
          modelAppliedSessions.delete(old);
          delete state.sessionPolicies[key];
          reverse.delete(old);
          forgetDeliveryCursor(old);
          collectors.delete(old);
          sendToolSucceededSessions.delete(old);
          pendingSendToolCalls.delete(old);
          v2TurnStartAt.delete(old);
          turnLeaseNoted.delete(old);
          toolCallNames.delete(old);
          social.silentTurns.delete(old);
          social.exitingSessions.delete(old);
          const pe = pending.get(key);
          if (pe) {
            clearTimeout(pe.timer);
            cancelPendingEntry(pe).catch(() => {});
          }
          pending.delete(key);
          queued.delete(key);
          queuedHintAt.delete(key);
          sessionPromises.delete(key);
          drainPromptQueue(key, '会话已重置');
          social.recentMessages.delete(key);
          messageMediaStore.delete(key);
          social.pendingSummaries.delete(key);
          social.states.delete(key);
          social.silentContext.delete(key);
          slangWindows.delete(key);
          slangExtractionCooldowns.delete(key);
          slangSubmitTimes.delete(key);
          cancelSocialTimers(key);
          clearSocialV2Timers(key);
          pendingWakeKeys.delete(key);
          wakeConfigUpdatedKeys.delete(key);
          markReadCalledKeys.delete(key);
          wakeConfigMissCount.delete(key);
          forgetAgentToken(key);
          socialV2.conversations.delete(key);
          seenForwardIds.delete(key);
          saveSocialV2State();
          saveState();
          // 与 retireSession 一致：先终止 DSH 侧排队的工作，再归档（归档只隐藏会话）。
          try { await withTimeout(api.stopSessionWork(old), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
          catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await withTimeout(api.workspace.archiveSession({ sessionId: old }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
          await sendToQQ(key, '已重置会话，下次消息将开新上下文');
        }
        return;
      }
      if (plainContent === '/status') {
        const rs = readRoleState();
        await sendToQQ(key, `会话 ${state.sessions[key] ?? '未创建'}；白名单 ${allowed(kind, id, cfg) ? '通过' : '拦截'}；角色 ${rs.role ?? '无'}；模式 ${rs.mode}`);
        return;
      }
      if (plainContent === '/role' || plainContent.startsWith('/role ')) {
        const name = sanitizeRoleName(plainContent.slice(5).trim());
        if (!name || name === 'off' || name === 'clear') {
          writeRoleState(null, roleState.mode);
          await sendToQQ(key, '已清除角色，恢复正常人格。');
        } else {
          const roleFile = path.join(ROOT, 'roles', name + '.md');
          if (!fs.existsSync(roleFile)) {
            await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目录。`);
          } else {
            writeRoleState(name, roleState.mode);
            await sendToQQ(key, `已切换角色：${name}。`);
          }
        }
        return;
      }
      if (plainContent === '/silent' || plainContent === '/quiet') {
        writeRoleState(roleState.role, 'silent');
        await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
        return;
      }
      if (plainContent === '/active' || plainContent === '/speak') {
        writeRoleState(roleState.role, 'active');
        await sendToQQ(key, '已退出静默模式，恢复正常回复。');
        return;
      }
      // 管理员调试用：她现在什么心情、心里怎么排这几个人、语音会被偏成什么样。
      if (plainContent === '/心情' || plainContent === '/mood') {
        await sendToQQ(key, describeEmotion(emotionStore, key, emotionCfgOf(cfg), {
          ownerQQ: String(cfg?.ownerQQ ?? ''),
          ownerLabel: '管理员',
          nowMs: Date.now()
        }));
        return;
      }
      // 只是把心情拨回基线：关系、记仇、好感一个人都不动（那是 /原谅 的事）。
      if (plainContent === '/心情重置' || plainContent === '/mood-reset') {
        resetMood(emotionStore, key, emotionCfgOf(cfg), Date.now());
        saveEmotionStore();
        await sendToQQ(key, '心情调回基线了（记仇和关系没动，要清记仇用 /原谅）。');
        return;
      }
      if (plainContent === '/脾气' || plainContent === '/attitude') {
        const entries = listAttitude(emotionStore, key, { cfg: emotionCfgOf(cfg).grudge });
        await sendToQQ(key, describeAttitude(entries));
        return;
      }
      if (plainContent === '/原谅' || plainContent === '/forgive') {
        const result = forgive(emotionStore, key, '', { cfg: emotionCfgOf(cfg) });
        if (result.changed) saveEmotionStore();
        await sendToQQ(key, result.changed ? `已把 ${result.affected.length} 个人从脾气名单里划掉（只清本会话，好感也回正）。` : '脾气名单本来就是空的。');
        return;
      }
      if (/^\/(原谅|forgive)\s+.+$/.test(plainContent)) {
        const who = plainContent.replace(/^\/(原谅|forgive)\s+/, '').trim();
        const result = forgive(emotionStore, key, who, { cfg: emotionCfgOf(cfg) });
        if (result.changed) saveEmotionStore();
        await sendToQQ(key, result.changed ? `已原谅「${who}」（只清本会话，好感也回正）。` : `脾气名单里没有「${who}」。`);
        return;
      }
      // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
    }

    // 二代仿真模式（reserved2）：唤醒调度
    if (currentMode === 'reserved2') {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []));
      // 情绪：谁在骂她、谁在撩她、她说完没人接，都在这里记一笔（管理员豁免）。只影响提示词，不改消息流。
      // 记账文本只取这条消息自己的文字：@昵称 与引用原文都不算 ——
      // 群里有人名字里带「丑八怪/垃圾/蠢」，@ 他一下不该让她白记一笔。
      const emotionText = await segmentsToText(event.message ?? [], { includeReply: false, includeAt: false });
      // 只认「冲着她来的」话：@她本人或引用她 → 直接算；否则还要靠 detectTargeting
      // 认名字/第二人称。群里互喷、「分享完也没用」这类不动情绪（最多少量 gossip）。
      const atSelf = Array.isArray(event.message) && event.message.some((seg) => seg && seg.type === 'at' && String(seg.data?.qq) === String(event.self_id ?? ''));
      const emotionAddressed = !!(atSelf || quoteTargetIsSelf);
      // 纯表情/纯图也算一次互动：表情包递的是情绪、图片递的是分享欲，所以媒体信息一起传下去。
      const hasMedia = Array.isArray(mediaList) && mediaList.length > 0;
      recordEmotionV2(cfg, key, {
        userId: event.user_id,
        name: sender,
        text: emotionText,
        isOwner,
        addressedToSelf: emotionAddressed,
        targetText: textContent,
        hasMedia,
        stickerOnly: hasMedia && !String(emotionText || '').trim()
      });
      // 管理员一哄就消气（抱抱/亲亲/别气了/点名原谅）：心情顺下去，点名的那位连记仇分一起清。
      sootheEmotionV2(cfg, key, { text: plainContent, isOwner });
      // 二代同样收集群聊黑话学习素材（AI 自主提交之外，桥接仍自动提取高频陌生词）
      if (kind === 'group') feedSlangWindow(key, sender, plainContent);
      if (socialV2.paused) {
        appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
        return;
      }
      const st = getSocialV2State(key);
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf);
        if (reason) {
          // 触发消息是不是管理员发的，入站这一行已经算好了：直接带下去。
          // @ 她 = 进管理员槽（专属人格）；群友 @ 才是 #guest 槽，两者不再靠事后反查猜。
          scheduleWakeV2(key, reason, { seq: Number(st.lastUnreadSeq) || 0, owner: isOwner });
        }
      }
      appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
      return;
    }

    // 黑话学习素材：只从群聊普通消息进入滚动窗口（命令/角色控制语不学；只学当前消息自己的文字，不学引用原文）
    if (kind === 'group') {
      feedSlangWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
    }

    // 角色扮演提示注入（仅注入给 agent，不影响群友之间的正常对话语义）
    // 【按对象切人格】管理员走当前角色卡，群友走「小鲸鱼」。
    const roleHint = roleCardByName(isOwner && (String(key || '').startsWith('private:') || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || '') : GUEST_ROLE_NAME, 'v1');

    // 群聊里带发送者信息，私聊不用；角色提示注入到消息开头（agent 可见）；
    // 管理员消息带身份标记（供 agent 识别，但其权限仍受工具面硬限制）
    const modelContent = currentMode === 'closed-agent' && isOwner ? textContent : sanitizeUntrustedText(textContent);
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理员】' : '')
      + (kind === 'group'
        ? `${sanitizeUntrustedText(event.sender?.card || event.sender?.nickname || String(event.user_id))}：${modelContent}`
        : modelContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

    // 仿真群友模式：reserved 走状态机（观望/活跃/试探/退场）
    if (isSocialEnabled()) {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始终感知
      const st = socialState(key);

      // 退场中：收尾发言发出前不再接话，新消息进入摘要
      if (st.phase === 'exiting') {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 退场中，新消息转入摘要`);
        return;
      }

      // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
      if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
        return;
      }

      // 活跃 / 试探中：有新消息 → 保持活跃（或从试探回到活跃）
      if (st.phase === 'active' || st.phase === 'probing') {
        st.phase = 'active';
        st.lastActiveMessageAt = Date.now();
        st.probeDeadline = 0;
        // 私聊：发给你就是叫你，直接即时投递，不等轮询、不参与沉默
        if (kind === 'private') {
          const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
          scheduleSocialReply(
            key, promptText,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '私聊即时回应',
            false,
            mediaList
          );
          log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
          return;
        }
        log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
        return;
      }

      // 启动阶段（观望）：触发条件 ① 明确对 AI 说（含引用机器人自己） ② 普通消息小概率
      // 指向性判断只基于当前消息自己的文字，不把引用原文算作“在叫 AI”
      const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
      const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
      if (!direct && !randomTrigger) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
        return;
      }

      // 触发成功：进入活跃，贴最近上下文 + 当前消息 + 人格（仅此一次），让 AI 回复
      enterActive(key);
      const roleHint = roleCardByName(isOwner && (String(key || '').startsWith('private:') || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || '') : GUEST_ROLE_NAME, 'v1');
      const currentLine = (isOwner && kind === 'private') ? `【管理员】${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}` : `${sanitizeUntrustedText(sender)}：${sanitizeUntrustedText(textContent)}`;
      const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
      const replyInstruction = direct
        ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
        : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
      const promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
      if (isOwner && kind === 'private') {
        log(`社交模式：管理员私聊触发，立即投递 ${key}`);
        await deliverPrompt(key, promptText, { media: mediaList });
      } else {
        scheduleSocialReply(
          key, promptText,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '触发进入活跃',
          false,
          mediaList
        );
      }
      return;
    }

    // 普通聊天（chat / closed-agent）也走**同一个按会话 FIFO**（promptQueues）。
    //
    // 旧实现把 ensureSession → resolveMediaList → api.sessions.prompt 全写在这个函数里：
    // 先发的图片要等下载/压缩，后到的纯文本没有这段 await，于是先提交给 DSH ——
    // 模型看到的顺序变成「文本 B 在前、图片 A 在后」，QQ 上的回复顺序/上下文也跟着颠倒。
    // 把「媒体解析 + prompt 提交」一起放进同一条队列项，才能在会话内严格按到达顺序提交。
    if (!dshReady) await sendQueueHintOnce(key);
    const result = await deliverPrompt(key, promptText, { media: mediaList });
    if (result?.queued) {
      await sendQueueHintOnce(key);
      log(`DSH 不可用，消息入队 (${key})`);
      return;
    }
    if (result?.retried) return;
    if (result?.ok && !result.command && cfg.ackMessage && currentMode !== 'reserved2') {
      await sendToQQ(key, cfg.ackMessage);
    }
    if (result?.ok) log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批。返回 true 表示这次消息被消费掉了（不再进聊天流）。
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      // 提问的答案会作为 agent 提问的权威回执发回 agent loop，因此与审批同级：只认 owner。
      // 非 owner 的回复既不该被当成答案，也不该被吞掉（调用方已按 isOwner 过滤，这里兜底）。
      if (!isOwner) return false;
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提问 (${key}):`, receipt);
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  // ── 撤回事件（group_recall / friend_recall）──────────────────────────────────
  //
  // 上游只挂了 `notify`（拍一拍），**完全没有**撤回分支。后果：
  //
  //   ① 被撤回的消息仍然留在 recentMessages / unread 里，模型还能读到它 ——
  //      "撤回"在用户认知里是"这句话不算数了"，但在模型上下文里它照旧生效；
  //   ② 模型可能引用一条**已经不存在**的消息（引用/看图/复述都会指向空气）；
  //   ③ 群友可以"发敏感内容 → 撤回"来规避，而桥接这边什么都没发生。
  //
  // 这里把撤回落到存储层：命中 messageId 的条目替换成占位（保留 seq/时间，不删条目
  // —— 删掉会让 seq 出现空洞，而已读水位是按 seq 走的）。同时清掉派生缓存
  // （引用解析缓存 / 媒体缓存 / 转发 id / 黑话窗口），否则它们还会把原文吐出来。
  function handleRecallNotice(event) {
    const type = event?.notice_type;
    if (type !== 'group_recall' && type !== 'friend_recall') return false;
    const groupId = event?.group_id ?? event?.groupId ?? null;
    const key = groupId != null ? convKey('group', String(groupId)) : convKey('private', String(event?.user_id ?? ''));
    const canonical = canonicalV2Key(key);
    const messageId = event?.message_id != null ? String(event.message_id) : '';
    if (!canonical || !messageId) return false;
    const st = socialV2.conversations.get(canonical);
    if (!st) return false;

    const originals = [...(st.recentMessages || []), ...(st.unread || [])]
      .filter((m) => m && String(m.messageId ?? '') === messageId);
    if (!originals.length) return false;

    // 占位：保留 seq 与时间（水位与排序都依赖它们），正文换成明确标记。
    const placeholder = (m) => ({
      ...m,
      text: '[该消息已被撤回]',
      plain: '[该消息已被撤回]',
      tail: '',
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      recalled: true
    });
    for (const field of ['recentMessages', 'unread']) {
      st[field] = (st[field] || []).map((m) => (String(m?.messageId ?? '') === messageId ? placeholder(m) : m));
    }
    // 派生缓存必须一起清，否则它们还会把原文吐回去。
    for (const cached of replyInfoCache.keys()) {
      if (String(cached).startsWith(`${canonical}:`)) replyInfoCache.delete(cached);
    }
    const media = messageMediaStore.get(canonical);
    if (media) {
      media.delete(messageId);
      for (const m of originals) if (m.seq != null) media.delete(String(m.seq));
    }
    for (const m of originals) {
      for (const fid of m.forwardIds || []) seenForwardIds.get(canonical)?.delete(String(fid));
    }
    saveSocialV2State();
    log(`已处理撤回：${canonical} messageId=${messageId}`);
    return true;
  }

  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    if (ignoredSender(senderId, cfg)) return;
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己发出的拍一拍不回灌给 AI（避免把“我拍了别人”当成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch {}
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (currentMode !== 'reserved2') return;
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke', { seq: Number(st.lastUnreadSeq) || 0, owner: isOwner });
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超时，已取消该请求');
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // DSH 事件流 → QQ

  /**
   * 把一条 session/event 喂给该会话的 turn collector，并维护 collectors 的生命周期。
   *
   * 两条不变量（都曾被真实故障踩过）：
   *   ① 只为 turn/start 建 collector —— 任何事件都建的话，一条重连后补发的
   *      assistant/message 就会留下永不结束的空 collector，而「会话是否繁忙」正是按
   *      collectors.has() 判断的 ⇒ 这个会话从此再也收不到唤醒；
   *   ② turn/end 即使没有匹配的 turn/start（重连快照没带上）也要清掉已成空壳的
   *      collector，否则同样会永久繁忙。
   */
  function trackTurnEvent(sessionId, event) {
    // 交付游标：live turn/start 记录“已开始”，live turn/end 记录“已交付”。
    // 必须在 `if (ended)` 的发送分支之前推进：ended 分支有大量 continue（静默、工具已发、
    // 安全拦截、空回复……），无论哪种都说明这个回合已经被 live 通道消费过，不能再补发。
    if (event?.type === 'turn/start') markTurnStarted(sessionId, event.data?.turn, event.seq);
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      markTurnDelivered(sessionId, ended.turn, event?.seq);
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  async function pumpMux() {
    // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
    // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      try {
        log('连接 DSH 事件流…');
        for await (const envelope of api.events.mux({})) {
          framesThisStream += 1;
          const frame = envelope.payload;
          // 会话开场快照：喂 token 账本 + 重建未结束回合；其中的**历史** turn/end 绝不能
          // 走 session/event 通道（那会把早已结束的回合当成新回合去发 QQ 回复）。
          // 断线窗口内完成的回合由 replayCompletedTurns 按持久化游标补发并去重。
          if (frame.type === 'session/snapshot') {
            await handleSessionSnapshot(frame.sessionId, frame.snapshot);
            continue;
          }
          if (frame.type === 'session/event') {
            // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
            // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
            recordSessionUsage(frame.sessionId, frame.event);
            const key = reverse.get(frame.sessionId);
            if (!key) {
              // 黑话学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
              if (learnerSessions.has(frame.sessionId)) {
                // 与主 collector 同样的道理（issue #26 的补充）：**只有 turn/start 才建** collector。
                // 迟到事件（session/end-seed、session/title、model/selection…）不会有 turn/end，
                // 若在这里顺手建一个，它会永远留在 learnerCollectors 里并吞掉后续 turn 事件，
                // 等待者要么拿不到结果、要么拿到错位的文本。
                let learnerCollector = learnerCollectors.get(frame.sessionId) ?? null;
                if (!learnerCollector && frame.event.type === 'turn/start') {
                  learnerCollector = createTurnCollector();
                  learnerCollectors.set(frame.sessionId, learnerCollector);
                }
                const learnerEnded = learnerCollector ? learnerCollector.push(frame.event) : null;
                if (learnerEnded) {
                  learnerCollectors.delete(frame.sessionId);
                  const waiters = learnerWaiters.get(frame.sessionId) ?? [];
                  const waiter = waiters.shift();
                  if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
                  if (waiter) {
                    clearTimeout(waiter.timer);
                    if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                      waiter.resolve(learnerEnded.text);
                    } else {
                      waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
                    }
                  }
                  // 旧学习会话 turn 结束后从集合移除，避免残留
                  if (frame.sessionId !== slangLearnerSessionId) {
                    learnerSessions.delete(frame.sessionId);
                    api.events.forget?.(frame.sessionId);
                    modelAppliedSessions.delete(frame.sessionId);
                  }
                }
              }
              continue;
            }
            // 【会话内对话】手打轮的释放必须排在 isCurrentSession 之前：turn/end 到达时那个判定
            // 可能已经 false（会话切走/归档/重置），排在后面就永远清不掉，QQ 发送被按死 10 分钟。
            if (frame.event?.type === 'turn/end' && frame.sessionId) v2NoteTurnEndBySession(frame.sessionId);
            // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
            if (!isCurrentSession(key, frame.sessionId)) continue;
            // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
            if (frame.event.type === 'turn/start') {
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              v2TurnStartAt.set(frame.sessionId, Date.now());
              turnLeaseNoted.delete(frame.sessionId);
              // 记下"这一轮开始时已经收到的最新 seq"：回合结束时用它算差集，
              // 把这一轮跑的过程中新到、而模型完全没机会看到的消息补给她。
              const turnSt = getSocialV2State(key);
              turnStartUnreadSeq.set(key, Number.isSafeInteger(turnSt.lastUnreadSeq) ? turnSt.lastUnreadSeq : 0);
              // 不是唤醒回合、且距桥接上次投递很久才开始的 turn = 主人在 DSH 会话里手打 => 本轮不发群。
              v2NoteTurnStart(key, pendingWakeKeys.has(key), frame.sessionId);
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              const callId = frame.event.data?.callId;
              const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
              appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pending = pendingSendToolCalls.get(frame.sessionId);
                  if (!pending) {
                    pending = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pending);
                  }
                  pending.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              // 不能用 String()：resultBlock.error 常常是 {code, message} 对象，
              // String(对象) 会变成 "[object Object]"，真错因被彻底吞掉
              // （2026-10-28 审计：tool-calls.jsonl 里 8 条 qq_wait_for_messages 的
              //  "Error: [object Object]" 全部由此产生，排查时等于零信息）。
              const rawResultError = resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '';
              const errorText = resultError
                ? (typeof rawResultError === 'string'
                  ? rawResultError
                  : (rawResultError?.message ?? rawResultError?.code ?? (() => {
                    try { return JSON.stringify(rawResultError); } catch { return String(rawResultError); }
                  })()))
                : '';
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key,
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: errorText ? sanitizeToolArgs(errorText) : null
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pending = pendingSendToolCalls.get(frame.sessionId);
                if (pending?.has(callId)) {
                  pending.delete(callId);
                  if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  }
                }
              }
            }
            // collector 生命周期见 trackTurnEvent()：只为 turn/start 建、空壳 turn/end 即清。
            const { ended } = trackTurnEvent(frame.sessionId, frame.event);
            if (ended) {
              // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
              // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
              const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
              const isSilentTurn = silentQueueNow.length > 0;
              if (currentMode === 'reserved2' && key && !isSilentTurn) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
                // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
                if (turnStart > 0 || sendToolHit) {
                  const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                      st.wakeConfig = defaultWakeConfigV2();
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State();
                } else {
                  log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                }
              }
              v2TurnStartAt.delete(frame.sessionId);
              collectors.delete(frame.sessionId);
              turnLeaseNoted.delete(frame.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
              const isFarewell = social.exitingSessions.has(frame.sessionId);
              if (isFarewell) social.exitingSessions.delete(frame.sessionId);
              // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
              // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
              const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                else social.silentTurns.delete(frame.sessionId);
                log(`摘要投喂 turn 结束，静默 (${key})`);
                continue;
              }
              // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
              // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默/后台提醒回合已在上方 continue，不触发。
              if (pendingWakeKeys.has(key)) {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
                  ensureWakeableV2(getSocialV2State(key), { key });
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  wakeConfigMissCount.delete(key);
                } else {
                  const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
                  const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
                  if (currentMiss < maxReminders) {
                    wakeConfigMissCount.set(key, currentMiss);
                    pendingWakeKeys.add(key);
                    armPendingWakeLease(key);
                    deliverPrompt(key, buildWakeReminderPromptV2(key, scopeOwnerForSession(key, frame.sessionId))).then((result) => {
                      if (result && result.ok === false) {
                        pendingWakeKeys.delete(key);
                        disarmPendingWakeLease(key);
                      }
                    }).catch((error) => {
                      pendingWakeKeys.delete(key);
                      disarmPendingWakeLease(key);
                      log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
                    });
                    log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
                  } else {
                    const st = getSocialV2State(key);
                    st.wakeConfig = defaultWakeConfigV2();
                    saveSocialV2State();
                    log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
                  }
                }
              }
              // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次（定时器类与消息类语义不同，
              // 详见 replayPendingWakeReasonsV2 的注释）。
              replayPendingWakeReasonsV2(key);
              // 这一轮跑的过程中群里又说了话、而模型完全没机会看到：紧接着补一次补看唤醒
              // （见 scheduleCatchupWakeV2：画图/看视频这类长任务期间的消息以前会永久漏掉）。
              scheduleCatchupWakeV2(key);
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                const plain = mdToPlain(ended.text);
                // 纯 Markdown/空白输出按“无文本”处理，避免后续 planSocialTimeline 拿空串崩溃。
                if (!plain.trim()) {
                  log(`agent 回复为空（仅格式/空白）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 空退场回合，回到观望`);
                    }
                  }
                  continue;
                }
                // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
                if (isSilentMarker(plain)) {
                  log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场选择静默，回到观望`);
                    }
                  }
                  continue;
                }
                // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                if (sendToolSucceeded) {
                  log(`工具已发送消息，跳过自动转发 (${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 工具发送后退场完成，回到观望`);
                    }
                  }
                  continue;
                }
                // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                const hasKnownToken = hasKnownTokenFragment(plain);
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                  appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                  if (cfg.security?.interceptNotify !== false) {
                    await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
                  }
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言被拦截，回到观望`);
                    }
                  }
                  continue;
                }
                // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
                if (isSocialEnabled()) {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
                      }
                    }
                    continue;
                  }
                  const timeline = planSocialTimeline(plain, cfg.social);
                  const messages = timeline.main;
                  log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
                  appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
                  if (messages.length > 1) {
                    await sendBurstToQQ(key, messages, cfg.social);
                  } else {
                    await sendToQQ(key, messages[0], { ai: true });
                  }
                  // 发言后刷新活跃时间，并调度可能的二次补刀
                  const st = socialState(key);
                  if (isFarewell) {
                    // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言完成，进入观望`);
                  } else if (st.phase === 'exiting') {
                    // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
                    log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
                  } else {
                    if (lastSendSucceeded(key)) {
                      st.lastActiveMessageAt = Date.now();
                      st.lastAiReplyAt = Date.now();
                      log(`社交模式：发言完成，刷新活跃时间 (${key})`);
                    } else {
                      // 发送其实失败了（网关报错/超时/被限流）。旧代码照样刷新时间戳，
                      // 于是「我说过话了」这个判断被写进状态：主动发言概率被压低、
                      // 活跃调度往前走，而群里根本没收到消息。这里不刷新，让下一轮照常补上。
                      log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
                    }
                  }
                } else if (currentMode === 'reserved2') {
                  log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                  forwardStudyReportV2(key, plain);
                  appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                } else {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    continue;
                  }
                  log(`agent 回复 (${key}) ${plain.length} 字`);
                  appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  await sendToQQ(key, plain, { ai: true });
                }
              } else if (ended.reason.kind === 'error') {
                await reportTurnFailure(key, 'error', ended.reason.error);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言出错，回到观望`);
                  }
                }
              } else if (ended.reason.kind === 'aborted') {
                await reportTurnFailure(key, 'aborted');
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言中止，回到观望`);
                  }
                }
              } else if (!ended.text.trim()) {
                // completed 但没文本（纯工具调用回合）
                log(`回合完成但无文本 (${key})`);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场回合无文本，回到观望`);
                  }
                }
              }
            }
          } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
            // 黑话学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
            try {
              if (frame.type === 'question/requested') {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
                });
              } else {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: 'rejected' }
                });
              }
              log('黑话学习会话自动跳过提问/审批');
            } catch (error) {
              log('自动响应学习会话提问/审批失败:', error?.message ?? error);
            }
          } else if (frame.type === 'question/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
            const lines = frame.questions.map((q, i) => {
              const qText = String(q.question ?? '');
              const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
              if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
              const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
              let s = `${i + 1}. ${safeQuestion}`;
              if (q.options?.length) {
                const opts = q.options.map((o) => {
                  const label = String(o.label ?? '');
                  const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                  if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
                  return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
                });
                s += '\n   ' + opts.join(' ');
              }
              return s;
            });
            await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
            await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
          } else if (frame.type === 'approval/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
            const rawReason = frame.reason ?? '';
            const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
            if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
            const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
            const reason = safeReason ? `\n理由：${safeReason}` : '';
            const rawToolName = frame.toolName ?? '';
            const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
            if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
            const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
            await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
            await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
          } else if (frame.type === 'stream/error') {
            log('事件流错误:', frame.error);
            // [selfheal] 宿主侧会话消失（DSH 重启/归档/换端口）：那个回合永远不会有 turn/end，
            // 忙标记和 30 分钟租约就白等着——整段时间里这个会话的 @ 全被当成「繁忙」暂存。
            // 既然宿主明说 not-found，就直接退役该槽，下次唤醒会自己重建会话。
            try {
              const errText = JSON.stringify(frame.error ?? {});
              if (/session\/not-found/i.test(errText)) {
                const gone = String(frame.error?.details?.sessionId || (errText.match(/session \"([^\"]+)\"/) || [])[1] || '');
                let hitKey = '';
                if (gone) {
                  for (const [k, sid] of Object.entries(state.sessions || {})) { if (String(sid) === gone) { hitKey = k; break; } }
                }
                if (hitKey) {
                  log(`[自愈] 宿主侧会话已消失（${gone}）：退役 ${hitKey}，下次唤醒自动重建`);
                  try { retireSessionOne(hitKey); } catch (error) { log('[自愈] 退役失败:', error?.message ?? error); }
                } else if (gone) {
                  v2TurnStartAt.delete(gone);
                  log(`[自愈] 宿主侧会话已消失（${gone}）：本地无映射，仅清回合记录`);
                }
              }
            } catch (error) { log('[自愈] 处理会话消失失败:', error?.message ?? error); }
          }
        }
        // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
        // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
        log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social.exitingSessions.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        // 长轮询（qq_wait_for_messages）的租约也要清：它的 req.on('close') 在事件流
        // 断开时不一定触发，残留租约会用 429 卡住该会话最长 15 分钟的等待工具。
        activeWaits.clear();
        // 并入的等待同样要放掉：否则事件流断开时挂在上面的第二个 qq_wait_for_messages
        // 会一直等到它自己的 HTTP 预算耗尽，白等一整轮。
        for (const [, pending] of pendingWaits) {
          try { pending.resolve?.({ ok: false, error: '事件流已断开，等待被取消，请重新调用' }); } catch { /* ignore */ }
        }
        pendingWaits.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 侧事件流协议/版本不匹配'
            + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.snowluma.wsUrl,
    accessToken: cfg.snowluma.accessToken || undefined,
    reconnect: true
  });

  bot.onPrivateMessage(async (event) => {
    // 统一按字符串比较：网关可能把 id 序列化成 number/string 混用，
    // 用 `===` 漏掉自己发的消息会进入正常处理（reserved2 下 AI 会回答自己 / chat 下可能回复循环）。
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('处理群消息出错:', error?.message ?? error); }
  });
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('处理拍一拍事件出错:', error?.message ?? error); }
  });
  // 撤回事件走独立的 notice_type（group_recall / friend_recall），不是 notify 的 sub_type。
  for (const noticeType of ['group_recall', 'friend_recall']) {
    try {
      bot.onNotice(noticeType, async (event) => {
        try { handleRecallNotice({ ...event, notice_type: noticeType }); }
        catch (error) { log('处理撤回事件出错:', error?.message ?? error); }
      });
    } catch (error) {
      // 不同 OneBot 实现的订阅方法可能不同；注册失败不影响主链路。
      log(`（撤回事件订阅不可用 ${noticeType}：${error?.message ?? error}）`);
    }
  }

  // ── 上游健康：任何事件包都算「SnowLuma 还活着」，心跳还额外带接收链路健康度 ──
  // 用 onEvent 挂一个**旁路**订阅（不影响主链路）：
  //   · 任意事件包 → 记账（证明 SnowLuma 进程 + WS 链路还在）；
  //   · `meta_event/heartbeat` → 读载荷里的 `status.good`。**这是主信号**：
  //     SnowLuma 每 30 秒无条件发一次心跳，而 good = online && receiveHealthy 是它对
  //     「QQ → hook → 我」这条接收链路的自评（实测核对过 1.14.9 运行时源码）。
  //     免费、及时，且**不依赖较新的运行时**。
  // 注册失败不影响主链路（不同 SDK 版本的订阅方法可能不同），所以整体包在 try 里。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 类型里声明（OneBotMetaEvent 只声明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，读取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        if (typeof event.status?.online === 'boolean') snowlumaHealth.accountOnline = event.status.online;
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路订阅不可用，健康检测退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（账号会话边沿）。老运行时不会发这个事件，
  // 所以它只是加分项：收到就记下来，收不到不影响其它判断。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.accountOnline = sub === 'online';
      if (sub === 'offline') {
        log('⚠️ SnowLuma 报告 QQ 账号会话已离线（bot_status: offline）—— QQ 侧掉线或被顶号，'
          + '在重新登录之前群里不会有任何消息进来。');
      } else if (sub === 'online') {
        log('SnowLuma 报告 QQ 账号会话已上线（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 订阅不可用（SnowLuma 运行时较旧？）：${error?.message ?? error}）`);
  }

  bot.on('open', () => {
    // 用实际连接地址（自愈后可能与 config 里的初值不同，别打印过期的那个）
    const connectedUrl = bot.url ?? cfg.snowluma.wsUrl;
    snowlumaHealth.connected = true;
    snowlumaHealth.everConnected = true;
    log(`SnowLuma 已连接：${connectedUrl}`);
    // 「已连接」只说明与 SnowLuma 的 WebSocket 通了，**不说明 QQ 侧收得到消息** ——
    // 这个区别见 startSnowlumaWatch 的说明。这里顺手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // 读取机器人昵称（用于社交模式"被提到"识别）；重连后也会刷新
    bot.getLoginInfo().then((login) => {
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        selfDisplayName = String(login.nickname).trim();
        log(`机器人昵称: ${login.nickname}`);
      }
      if (login?.user_id != null) selfUserId = String(login.user_id);
    }).catch(() => {});
    // 连接成功后顺手确认一下 token 是否已跟当前账号对齐；不一致就写回 config.json，
    // 让 MCP 工具（另一个进程）也能拿到正确的 token。
    void syncTokenToFile();
  });

  /**
   * SnowLuma 恢复连接时自愈 accessToken。
   *
   * 为什么需要：SnowLuma 的 OneBot 配置按账号分文件（config/onebot_<QQ号>.json），
   * 每个账号 token 不同。换账号登录后，config.json 里的旧 token 会 401/连不上，
   * 而 SDK 的重连会一直用**构造时**那个 token 无限重试 —— 表现为"桥接活着但收发全废"。
   * 这里在每次重连失败时重新发现当前账号的 token 并热更新，随后自愈。
   */
  /**
   * 应用自愈结果：**HTTP token 与 WS token 是两个不同的值**。
   *   - cfg.snowluma.accessToken → HTTP 调用（发语音、fetch_ptt_text、get_msg 等）与写回 config.json
   *   - bot.accessToken          → WebSocket 连接（桥接的主链路，端口 3001）
   * 只修其中一个的话，桥接仍会以 1006 反复重连（实测踩过）。
   */
  async function applyHealedTokens(r) {
    // ⚠️ 端点跟随是可关的（`snowluma.followDiscoveredEndpoint: false`），默认保持原行为。
    //
    // 为什么需要这个开关：自愈会拿 `discoverSnowLumaConnection()` **发现到的** wsUrl
    // 覆盖掉配置里的值，并写回 config.json。这在"换了 QQ 账号所以端口变了"的主场景下
    // 是对的（端口确实是 per-account 的），但它**不区分**「用户写的是一个过期值」和
    // 「用户就是要指向别处」。后果：
    //   · 想跑第二个实例/指向另一份 SnowLuma 安装（多账号、测试、灰度）时，
    //     它会静默把端点改回去、连到发现到的那一份 —— 表现为"消息发到了另一个账号/群"，
    //     或者"我明明指向了 B 却一直在收 A 的消息"，很难归因；
    //   · 实测踩过：把 wsUrl 指向一个死端口想让它"别连"，启动后仍被改回真实端点并连上。
    // 关掉后仅更新与配置端点一致的 token，不能把另一实例的凭据套到用户指定的地址。
    const followEndpoint = cfg.snowluma?.followDiscoveredEndpoint !== false;
    const sameEndpoint = (a, b) => {
      try { return new URL(String(a)).href.replace(/\/+$/, '') === new URL(String(b)).href.replace(/\/+$/, ''); }
      catch { return false; }
    };
    const acceptHttpToken = followEndpoint || sameEndpoint(r.baseUrl, cfg.snowluma.httpUrl || 'http://127.0.0.1:3000');
    const acceptWsToken = !!r.wsUrl && typeof r.wsToken === 'string'
      && (followEndpoint || sameEndpoint(r.wsUrl, cfg.snowluma.wsUrl));
    const httpToken = acceptHttpToken ? r.token : cfg.snowluma.accessToken;
    const wsToken = (acceptWsToken ? r.wsToken : bot.accessToken) || undefined;
    const wsUrl = followEndpoint && acceptWsToken ? r.wsUrl : cfg.snowluma.wsUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== wsUrl;
    bot.accessToken = wsToken;
    // 端口也是 per-account 的（实测：换账号后 WS 从 3001 之类变到别的端口），
    // 只换 token 不换 URL 会一直 1006 重连。
    bot.url = wsUrl;
    if (wsChanged) log('🔄 SnowLuma WS 连接已更新');
    if (acceptHttpToken && cfg.snowluma.accessToken !== httpToken) {
      log('🔄 SnowLuma HTTP token 已更新');
      cfg.snowluma.accessToken = httpToken;
    }
    if (!acceptHttpToken || !acceptWsToken) {
      log('   已按 snowluma.followDiscoveredEndpoint=false 忽略其他端点及其凭据');
    }
    // 把确认可用的端点写回 config.json：下次启动直接就对了，不用再自愈一遍。
    // ⚠️ 必须在**改 cfg 之前**算出要写什么，但写文件时对照的是**文件里**的旧值 ——
    //    这里显式传 wsUrl，且不依赖 cfg 的内存值来判断"是否需要写"。
    // 关掉端点跟随时不写 URL：否则"我设了别处"这件事会被自愈持久化地抹掉。
    cfg.snowluma.wsUrl = wsUrl;
    if (followEndpoint && r.baseUrl) cfg.snowluma.httpUrl = r.baseUrl;
    try {
      const w = persistSnowLumaEndpoint(path.join(ROOT, 'config.json'), {
        ...(acceptHttpToken ? { accessToken: httpToken } : {}),
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（否则要等下一轮退避，最长要好几秒）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect(); } catch {}
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用）。 */
  async function syncTokenToFile() {
    try {
      const r = persistToken(path.join(ROOT, 'config.json'), cfg.snowluma.accessToken ?? '');
      // 只记「已写回」，不打印 token 片段：日志会被贴进 issue / 截图，
      // 前 4 个字符同样是凭据的一部分（CWE-532，见 PR #13）。
      if (r.updated) log('🔄 已把当前 token 写回 config.json');
    } catch {}
  }

  let tokenHealAt = 0;
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 节流：close 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        log(`⚠️ token 自愈失败（${reason}）：${r.error}`);
        return;
      }
      await applyHealedTokens(r);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
    }
  }

  bot.on('close', (info) => {
    snowlumaHealth.connected = false;
    log(`SnowLuma 连接断开（code=${info?.code ?? '?'}），重连中…`);
    // 连不上时最常见的原因就是换了 QQ 账号 → token 变了；顺手自愈。
    // 注意 1006 在**每次启动**都可能出现一次：HTTP token 与 WS token 是两个不同的值，
    // config.json 里存的是前者，WS 需要用自愈发现的那个（详见 bot.connect() 处的说明）。
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    // SDK 在 WS 升级被拒（401 / 建连失败）时可能**只 emit error、不 emit close**，
    // 于是挂在 close 上的 token 自愈永远不会触发 —— 表现为「桥接活着但收发全废」，
    // 用户只能靠手工改 token 绕过去（issue #19）。这里同样尝试一次（内部有 10s 节流）。
    // 🔴 2026-10-28 审计修复：旧代码只提取 code/message/reason/type，四个都空时退回
    // JSON.stringify(error) —— 而空 Error 的 JSON.stringify 正是 "{}"，于是日志里
    // 出现 11 条 `SnowLuma 错误：{}`，断线原因彻底丢失。这里补上 cause/stack/自有属性。
    const detailOf = (e) => {
      if (e == null) return '';
      if (typeof e === 'string') return e;
      if (typeof e !== 'object') return String(e);
      const parts = [e.code, e.message, e.reason, e.type, e.cause?.code, e.cause?.message].filter(Boolean);
      if (parts.length) return parts.map(String).join(' | ');
      // 优先用 stack 的头两行（TypeError/at xxx）：比整段 JSON dump 好读，也不会刷屏。
      if (e.stack) {
        const head = String(e.stack).split('\n').slice(0, 2).join(' ').trim();
        if (head) return head;
      }
      let dumped = '';
      try { dumped = JSON.stringify(e, Object.getOwnPropertyNames(e)); } catch { dumped = ''; }
      if (!dumped || dumped === '{}') dumped = String(e);
      return dumped;
    };
    const detail = detailOf(error);
    // 启动期第一次连不上是**设计如此**（HTTP token 与 WS token 不同，要等自愈发现），
    // 之前一律打「SnowLuma 错误」，每次重启都像出了故障。首次连接阶段降级成流程说明，
    // 连过一次之后再断才按错误记。
    log(snowlumaHealth.everConnected
      ? `SnowLuma 错误：${detail || '(无详情)'}`
      : `SnowLuma 首次连接失败（等 WS token 自愈，正常流程）：${detail || '(无详情)'}`);
    void healTokenIfStale(`error ${detail}`.trim().slice(0, 200));
  });

  // SnowLuma 尚未就绪时不阻塞桥接启动：SDK 自带后台重连，DSH 侧照常连接。
  bot.connect().catch((error) => {
    // 说明为什么"第一次连不上"在这里几乎是**必然**的，避免用户把它当成故障：
    // SnowLuma 的 **HTTP token（默认 3000）与 WS token（默认 3001）是两个不同的值**
    // （实测：同一个账号，两者不同；config.json 只能存一个，存的是 HTTP 那个）。
    // 所以 WS 首次连接通常会被拒 → close(1006) → 触发 token 自愈（重新发现 WS token）
    // → 重连成功后才是「SnowLuma 已连接」。若 homeDir 没配/被移动/读不到 SnowLuma 的
    // config/onebot_<QQ>.json，自愈就无从下手，这时才会一直连不上 —— 那种情况请查
    // 日志里的「token 自愈失败」与 config.json 的 snowluma.homeDir。
    log(`SnowLuma 首次连接未成功（将在后台自动重连并尝试自愈 WS token）: ${error?.message ?? error}`);
  });
  log('桥接已启动。按 Ctrl+C 退出。');
  // 预热表情库：启动时同步一次 QQ 收藏表情，失败不阻塞（AI 首次调用工具时还会再试）。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch((error) => log('启动预热表情库失败:', error?.message ?? error));
  }
  startDshWatch();
  startSnowlumaWatch();
  startConsoleServer();

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});

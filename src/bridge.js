import { createGroupWakeDelivery } from './group-wake-delivery.js';
import { createSessionCreation } from './session-creation.js';
import { createVoiceSynthesis } from './voice-synthesis.js';
import { createVideoWorkers } from './media/video-workers.js';
import { createVideoSender } from './media/video-sender.js';
import { createImageSender } from './media/image-sender.js';
import { createVideoOutbox } from './media/video-outbox.js';
import { registerVoiceActionRoutes } from './console/voice-actions.js';
import { createMessageIncoming } from './message-incoming.js';
import { createSocialIncoming } from './social-incoming.js';
import { createGroupIncoming } from './group-incoming.js';
import { createMessageCommands } from './message-commands.js';
import { createMessageTurns, corruptStoredSession } from './message-turns.js';
import { createMessageReplay } from './message-replay.js';
import { createMessageCursors } from './message-cursors.js';
import { createMessagePromptQueue } from './message-prompt-queue.js';
import { createGroupWakePrompt } from './group-wake-prompt.js';
import { createRelevanceCache, pickRelevantSlang } from './chat-relevance.js';
import { createVideoClipHandler } from './media/video-clip-handler.js';
import { createGroupReplyContext } from './group-reply-context.js';
import { createMessageOutboundPolicy } from './message-outbound-policy.js';
import { registerRestartRoutes } from './console/restart.js';
import { registerSessionActionRoutes } from './console/session-actions.js';
import { registerFileSendRoutes } from './media/file-send-route.js';
import { registerMediaSaveRoutes } from './media/save-route.js';
import { registerImageMessageRoutes } from './console/image-messages.js';
import { registerWebRoutes } from './console/web.js';
import { registerMessagingRoutes } from './console/messaging.js';
import { createBridgeLifecycle } from './bridge-lifecycle.js';
import { createGroupAccess } from './console/group-access.js';
import { registerGroupStateRoutes } from './console/group-state.js';
import { registerGroupPromptRoutes } from './console/group-prompt.js';
import { registerGroupHistoryRoutes } from './console/group-history.js';
import { registerGroupWakeRoutes } from './console/group-wake.js';
import { registerGroupWaitRoutes } from './console/group-wait.js';
import { registerGroupForwardRoutes } from './console/group-forward.js';
import { registerGroupMembersRoutes } from './console/group-members.js';
import { createGroupDelivery } from './group-delivery.js';
import { createTextDelivery, reportUnconfirmedSend } from './console/text-delivery.js';
import { isGroupReplyCancellation } from './group-send-policy.js';
import { registerGroupSendRoutes } from './console/group-send.js';
import { registerGroupStickerRoutes } from './console/group-stickers.js';
import { registerGalleryRoutes } from './console/gallery.js';
import { registerVoiceProfileRoutes } from './console/voice-profiles.js';
import { registerAvatarRoutes } from './console/avatar.js';
import { registerModeRoutes } from './console/mode.js';
import { registerAccessRoutes } from './console/access.js';
import { registerModelsRoutes } from './console/models.js';
import { registerSecurityRoutes } from './console/security.js';
import { registerSocialRoutes } from './console/social.js';
import { registerConfigRoutes } from './console/config.js';
import { registerSimulationRoutes } from './console/simulation.js';
import { createConsoleRouter } from './console/router.js';
import { registerDownloadRoutes } from './media/download-routes.js';
import { registerVideoGifRoutes } from './media/video-gif-route.js';
import { registerVideoFramesRoutes } from './media/video-frames-route.js';
import { registerVideoClipRoutes } from './media/video-clip-route.js';
import { registerStatusRoutes } from './console/status.js';
import { registerRolesRoutes } from './console/roles.js';
import { registerPresetsRoutes } from './console/presets.js';
import { registerSlangRoutes } from './console/slang.js';
import { registerMemesRoutes } from './console/memes.js';
import { registerSessionsRoutes } from './console/sessions.js';
import { registerOperationsRoutes } from './console/operations.js';
import { registerEmotionRoutes } from './console/emotion.js';
import { registerStickersRoutes } from './console/stickers.js';
import { registerFeedbackRoutes } from './console/feedback.js';
import { registerMemoryRoutes } from './console/memory.js';
import { registerLorasRoutes } from './console/loras.js';
import { registerTokensRoutes } from './console/tokens.js';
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
import { isDeepStrictEqual } from 'node:util';
import { groupAddress, groupCorrection } from './group-context.js';
import { createGroupState } from './group-state.js';
import { createGroupScheduler } from './group-scheduler.js';
import {
  createGroupHistory, unreadMessagesV2, unreadCountV2, readThroughSeqV2,
  acknowledgeMessagesV2, noteModelMessagesV2, findV2MessageBySeq
} from './group-history.js';
// 分槽轻量记忆与唤醒配置的业务策略（纯函数）：
// 桥接只保留「这次读写哪一槽 / 改完何时落盘 / 起哪个定时器」，规则本身在模块里，可离线验证。
import * as groupMemoryPolicy from './group-memory.js';
import * as groupWakePolicy from './group-wake.js';
import { backupLocalFile } from './local-backup.js';
import { addMemeWiki, countMemeWiki, listMemeWiki, memePrefetchText, readMemeMiss, removeMemeWiki } from './meme-wiki.js';
import { readJsonSafe, atomicWriteJson, atomicWriteTextSynced, atomicWriteText } from './config-store.js';
import {
  createRoleStore, applyRoleInjectLimit, sanitizeRoleName, knownPresetName,
  validateRoleName, validateRoleContent, ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES,
  ROLE_INJECT_MAX_CHARS_DEFAULT, PRESET_NAMES, PRESET_POLICY_REV,
} from './role-store.js';

/** 梗词库条数（唤醒提示里用）：库不存在或为空时不说具体数字，免得教她说一个不存在的数。 */
function memeWikiCountLabel() {
  try {
    const n = countMemeWiki();
    return typeof n === 'number' && n > 0 ? `本地 ${n} 条` : '本地词库';
  } catch {
    return '本地词库';
  }
}
import { drawBrief, composeDrawGuide } from './draw-prompt.js';
import { detectGenerated, imageSendDecision, createDrawRouting } from './draw-gate.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { buildRoleHintText, parseRoleSections, roleCharStats, roleSectionReport } from './role-card.js';
import { createScheduledGuard, cancelScheduledGuard, evaluateScheduledDelivery } from './social-reply-policy.js';
import { describeAttitude, ownerIntervention, listAttitude } from './attitude.js';
// 情绪引擎：老 attitude.js 只留「认脏话/认哄/骂人分档」这三件小事，心情和关系全部搬到 emotion.js。
import { mediaRequest, lockOwnerRecords, finishConcern, expressionFor, forgetEmotionMessage, baselineMood, describeEmotion, emptyEmotionStore, formatEmotionPrompt, forgive, listRelationLedger, setMoodState, migrateAttitudeStore, personChillOf, personHeatOf, personWarmthOf, normalizeEmotionConfig, normalizeEmotionStore, noteSelfSpoke, observe, resetMood, snapshotOf, toneProfile, voiceToneParams } from './emotion.js';
import { createEmotionReplay } from './emotion-replay.js';
import { hotList } from './lookup.js';
import { netStatusSnapshot } from './http-client.js';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';
import { createReplyOriginTracker } from './reply-origin.js';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken, resolveLiveDshBaseUrl } from './dsh-client.js';
import { ensureCloneService, touchVoiceService, setVoiceIdleMinutes, reconcileVoiceState } from './voice-ensure.js';
import { parseVoiceMarkers, VOICE_MARK_PROFILES } from './voice-marks.js';
import { readJsonBoundedFile } from './bounded-json.js';
import { createVoiceOutboxStore, voiceJobAuthorized } from './voice-persistence.js';
import { isWorkspaceStatePath, runWorkspaceReset } from './workspace-reset.js';
import { createSingOutbox, sendSongSegments, songReviewWarning } from './sing-outbox.js';
import { createVoiceOutbox } from './voice-outbox.js';
import { createMessageSendQueue } from './message-send-queue.js';
import {
  createInboundMessageQueue, createMessageIdHistory, createMessageTransport,
  createOutboundMessageLedger, definitelyNotSubmitted, deliveryError, toolSendBlocksFallback
} from './message-delivery.js';
// 桌面版每次启动换随机端口：这条链路扫候选端口找到真实 baseUrl（cfg.dsh.baseUrl 只当线索）。
import { discoverDshBaseUrl } from './dsh-endpoint.js';
import { mdToPlain, splitForQQ, truncateText } from './md-to-plain.js';
import { listProfiles, switchPatch, learnAndInstall } from './voice-clone.js';
import { resolveVoicePlan } from './voice-plan.js';
import { reviewVoiceAudio, trimVoiceSilence } from './voice-review.js';
import { speakerSimilarity, speakerSimilarityEres, mosScore } from './voice-worker.js';
import { asciiRefPath, textCoverage, probeReference } from './voice-quality.js';
import { singSong } from './singing.js';
import { runSelfcheck } from './selfcheck.js';
import { isVoiceOutputEnabled, normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS } from './social-tool-flags.js';
import { guardAlreadyRunning } from '../guard.mjs';
import { SENSITIVE_RE } from './sensitive.js';
import { validateFetchUrl } from './safe-fetch.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { describeAge, sanitizeUntrustedText } from './qq-model-view.js';
import { safeFetchBuffer, safeFetchRawBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { normalizeImageForModel } from './media-normalize.js';
import { extractBiliUrls, downloadBiliVideo, cleanupBiliCache, sanitizeVideoUrl, BILI_LIMITS, makeVideoThumb } from './bili-video.js';
import { fetchVideoViaDyx } from './dyx-video.js';
import { fetchVideoViaEgo } from './dyx-video-ego.js';
import { getXMediaViaFx, getXVideoViaFx, xStatusId, xVideoNumber, xVideoType } from './x-video-fx.js';
import { isXAccountHost, xAccountFetchEnabled, xPipelineOptions } from './x-policy.js';
import { createXFetchPipeline } from './x-fetch-pipeline.js';
import { downloadWithYtDlp, ytdlpPlatform } from './ytdlp-video.js';
import { createQqVideoPreparation } from './qq-video-preparation.js';
import { hasAudioStreamAsync } from './ytdlp-merge.js';
import { runMediaProcess } from './ffmpeg-async.js';
import { videoToFrameGrid, VIDEO_DEFAULTS, looksLikeVideo } from './video-frames.js';
import { dumpEgoCookiesNetscape } from './ego-cookies.js';
// 智能体「自己上网看」：贴吧这类必须过 JS 挑战的站点走 headless 浏览器，外链视频走 yt-dlp+抽帧。
import { readPage, findBrowser } from './web-read.js';
import { browseWithCookies, extractItems, itemsFromText } from './web-browse.js';
import { browseAttached, cdpAlive } from './chrome-attach.js';
import { browseViaEgo } from './ego-browse.js';
import { downloadVideo } from './media-fetch.js';
import { videoToGif, gifFailureText } from './video-gif.js';
import { VIDEO_CLIP_LIMITS, resolveVideoClipRange, clipVideo, videoClipVariantId, resolveAllowedVideoPath, safeVideoClipError, videoClipDownloadError } from './video-clip.js';
import { VIDEO_DEDUPE_MS, createVideoDeliveryTracker, videoFileId, videoSourceId, biliPartNumber, confirmedMessageId, imageReceiptStatus } from './video-delivery.js';
import { fetchGallery, downloadGalleryUrls } from './gallery-dl.js';
import { xTweetMediaEgo } from './x-tweet-ego.js';
import { downloadDouyinVideo, isDouyinUrl, makePlayCache, pairPlayUrls, resolveDouyinUrl, douyinAwemeId, douyinPostKind, downloadDouyinImages } from './douyin.js';
import { createVideoDownloadScheduler } from './video-download-scheduler.js';
import { createAlbumDelivery } from './album-delivery.js';
import { createMediaDelivery, videoDeliveryResult, looksLikeUnknownSendError } from './media-delivery.js';
import { videoDirectives } from './video-directives.js';
import { parseShareCard, videoMessageText, videoSegmentTexts } from './share-card.js';
import { dispatchVideoLinkBatch, extractMultiPlatformVideoUrls, reportVideoJobFailure, restoreActiveVideoLinks } from './video-link-batch.js';
import { AUDIO_EXTS, cleanupTemp, describeAudio, formatBytes, formatDuration, inspectAudio, listAudioFiles, parseTargetKey, processAudioVolume, resolveAudioProcessing, resolveAudioSource, safeJoinLibrary } from './send-voice-lib.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
import { createHookWatchdog } from './snowluma-hook-watchdog.js';
import { hardenDir, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse, forwardPreviewText } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
// 大肥鱼表情包（dsh-nekowhale-stickers）：正文里的 [sticker:名字] 由发送侧落地成一张 GIF 表情。
import { parseStickerMarkers, resolveSticker, ensureStickerFile, stickerPromptHint } from './nekowhale-stickers.js';
import { createTokenLedger } from './token-ledger.js';
import { CONFIG_DOCS } from './config-docs.js';
import { listenRecord, renderVoiceLine, warmupAsr } from './voice-listen.js';
import { searchIndex, getTracks, learnStyle, listStyles, getStyle, transcribeFile } from './asmr.js';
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
  dedupeSlangCandidates,
  shouldQueueSlangResearch,
  normalizeSlangContentKey,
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
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');

// 【按对象分会话】群聊里「管理员触发」和「群友触发」各用一个 DSH 会话，两边的对话历史互不可见。
// 为什么必须分会话：同一个会话里管理员那一轮的人格台词会一直留在历史里，群友那轮哪怕换了角色卡，
// 模型也会照着上一轮的示范继续演（实测 2026/10/29 09:55 群友发话，她仍回「主人要怎么罚人家都行」）。
// 提示词压不住历史示范，只能从会话层面隔离。私聊不分槽（只有管理员一个人）。
const GUEST_SLOT_SUFFIX = '.guest';
// 日志/界面里给槽贴个人话标签：同一个群两个会话，日志只打群号根本分不清谁在说话。
function slotLabelOf(key) {
  const s = String(key ?? '');
  if (s.endsWith(GUEST_SLOT_SUFFIX)) return '群友槽';
  return s.startsWith('private:') ? '私聊' : '管理员槽';
}

// 【输入宽容】群里两个槽的 key 长这样：group:123.guest。模型和操作者常直接把槽 key 当 target 填进来，
// 于是被「target 格式应为 group:群号 或 private:QQ号」挡回去。校验前先剥槽后缀 ——
// 槽只决定用哪个 DSH 会话/人格，发送与查询的目标永远是那个会话本身。
function normalizeConvKeyInput(value) {
  return String(value ?? '').trim().replace(/[.#:~]guest$/i, '');
}

// 兼容旧命名（#guest）：老 sessions.json / role-injected.json 里还留着这类 key，
// 迁移完成前必须照样能剥，否则那些槽会被当成独立会话、群友槽白重建一次。
const LEGACY_SLOT_SUFFIXES = ['#guest'];
function baseKeyOfConv(key) {
  const s = String(key || '');
  for (const suf of LEGACY_SLOT_SUFFIXES) {
    if (s.endsWith(suf)) return s.slice(0, -suf.length);
  }
  return s.endsWith(GUEST_SLOT_SUFFIX) ? s.slice(0, -GUEST_SLOT_SUFFIX.length) : s;
}
/**
 * 统一取智能体令牌。
 * 【2026-11-18 修·P1】原来同族端点取的令牌来源不一致：有的只认 x-agent-token 头、
 * 有的还认 body.token，于是可以「header 放 A、body 放 B」构造出判定与鉴权看到不同令牌的缝隙。
 * 这里统一成：两边都给且不一致 → 直接拒绝；只给一边 → 用那一边。
 */
function unifiedAgentToken(req, body) {
  const h = String(req?.headers?.['x-agent-token'] || '');
  const b = String(body?.token || '');
  if (h && b && h !== b) return { error: '令牌来源不一致（header 与 body 的 agent token 不同）' };
  return { token: h || b };
}


function sendAddressOfKey(key) {
  return normalizeConvKeyInput(key).split(':');
}
function slotKeyForScope(key, scope) {
  const s = String(key || '');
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
// ── 账号守卫：桥接只服务 EXPECTED_SELF_QQ 一个号 ──────────────────────────
// 2026-11-04 串号事故复盘：SnowLuma 同时挂了两个号（小肥鱼 ws 3001 / 大号 ws 3011），
// token 自愈会扫本机端口找「能用的 token」，直接扫到 3011，于是整场连的是大号，
// 还把 3010/3011 写回 config.json 持久化。事后只能靠人眼看日志发现，太晚。
// 死闸三道：QQ 登录信息 / 每条事件带的 self_id 只要不是白名单账号，
//   ① 事件直接丢，不进处理链  ② 出站发送一律拦下  ③ 打日志告警
// 真要换绑，改环境变量 BRIDGE_EXPECT_SELF_QQ 或下面这行的默认值。
const EXPECTED_SELF_QQ = String(process.env.BRIDGE_EXPECT_SELF_QQ ?? '1955853490').trim();
const SELF_GUARD = { seen: '', mismatch: false, dropped: 0 };
function noteSelfId(rawId, source) {
  const id = String(rawId ?? '').trim();
  if (!id || id === '0') return true;
  SELF_GUARD.seen = id;
  if (!EXPECTED_SELF_QQ || id === EXPECTED_SELF_QQ) {
    if (SELF_GUARD.mismatch) {
      SELF_GUARD.mismatch = false;
      try { log(`账号守卫：已回到 ${EXPECTED_SELF_QQ}（source=${source}）`); } catch {}
    }
    return true;
  }
  SELF_GUARD.dropped += 1;
  if (!SELF_GUARD.mismatch) {
    SELF_GUARD.mismatch = true;
    try {
      log(`账号守卫：连到的是 ${id}，期望 ${EXPECTED_SELF_QQ} —— 已切断收发（source=${source}）`);
    } catch {}
  }
  return false;
}
function assertSelfGuard(where) {
  if (!SELF_GUARD.mismatch) return;
  throw new Error(`发送已取消：当前连接账号 ${SELF_GUARD.seen} 不是 ${EXPECTED_SELF_QQ}（${where}）`);
}

let emotionMigrationNote = 0;
let emotionMigrationError = '';

function writeEmotionFile(store) {
  // 【2026-11-11 修·P2】原来用固定名 emotion.json.tmp + renameSync 无重试：
  // Windows 上 rename 覆盖会被 EPERM/占用打断（代码自己在别处注明过这个坑），
  // 而且固定 tmp 名两次并发写会互相踩。改用全仓统一的 atomicWriteJson（随机 tmp + renameWithRetry）。
  atomicWriteJson(EMOTION_FILE, store);
}

// 情绪：进程启动读一次，之后内存里维护，落盘走 800ms 防抖（改名写入，避免写一半被读到）。
// 【2026-11-18 修·P1】读取失败与「文件不存在」必须分开：原来任何一次读失败（BOM、被占用、
// 写了一半、权限）都落进同一条迁移/空库分支，紧接着就 writeEmotionFile 覆盖 —— 一个 BOM
// 就能把一个月的好感静默清零，而且全程零日志。现在非 ENOENT 一律进只读降级，绝不覆盖。
let emotionLoadError = null;
let emotionWritable = true;
let emotionDegradeLogged = false;
let emotionStore = (() => {
  try {
    const rawText = String(fs.readFileSync(EMOTION_FILE, 'utf8')).replace(/^\uFEFF/, '');
    return normalizeEmotionStore(JSON.parse(rawText));
  } catch (loadError) {
    const code = loadError && loadError.code;
    if (code !== 'ENOENT') {
      emotionLoadError = String((loadError && loadError.message) || loadError);
      emotionWritable = false;
      return emptyEmotionStore();
    }
  }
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
  if (emotionSaveTimer) clearTimeout(emotionSaveTimer);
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
  emotionSaveTimer = setTimeout(()=>flushEmotionStore(true), 800);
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
const emotionReplay = createEmotionReplay(emotionWritable ? STATE_DIR : null,msg=>log('[情绪] '+msg));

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

// ── 原子文件 / JSON 配置读写工具已抽到 src/config-store.js ─────────────────
// readJsonSafe / renameWithRetry / atomicWriteJson / atomicWriteTextSynced / atomicWriteText
// 由文件顶部 import 引入；BOM 兼容、错误文案、随机临时名 + fsync + rename 重试语义不变。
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
/**
 * ── 设置类字段统一落进 config.json（2026-11-12，爸爸要求「web 端的设置统一写入 config.json」）──
 *
 * 现状：控制台 9 个设置端点本来就「读整份 config → 改字段 → 原子写回」，但**运行态里也带着设置**：
 *   · global 暂停开关 paused  —— 只写 state/social-v2.json
 *   · 每会话 wakeConfig       —— 只写 state/social-v2.json
 * 于是同一条设置有两份真相，重启顺序不同就会互相覆盖（改了暂停、重启又变回没暂停）。
 * 现在统一成：config.json 是权威，state 那份继续保留当作运行态镜像（不破坏既有读取路径）。
 * 运行态（未读、消息、情绪、关系、定时器）一律不进 config.json。
 */
const CONFIG_JSON_FILE = path.join(ROOT, 'config.json');
function persistConfigSettings(mutate, reason) {
  try {
    const file = readConfigObject(CONFIG_JSON_FILE);
    mutate(file);
    atomicWriteJson(CONFIG_JSON_FILE, file);
    return true;
  } catch (error) {
    log(`[config] 写回失败（${reason}）：${error?.message ?? error}`);
    return false;
  }
}
/** config.json 里这份会话的唤醒配置（没有就返回 null）。 */
function configWakeConfigForV2(cfgRef, key) {
  try {
    const all = cfgRef?.socialV2?.wakeConfigs;
    const raw = all && typeof all === 'object' ? all[key] : null;
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * 一次性迁移（2026-11-12）：config.json 里还没有设置类字段时，把当前生效值补写进去。
 * 只在「config 里完全没有」时写，避免用旧的运行态覆盖用户后来在 web 端改过的设置。
 */
function migrateSettingsToConfigV2(cfgRef, socialV2Ref) {
  try {
    const all = cfgRef?.socialV2?.wakeConfigs;
    const hasWake = all && typeof all === 'object' && Object.keys(all).length > 0;
    const hasPaused = typeof cfgRef?.socialV2?.paused === 'boolean';
    if (hasWake && hasPaused) return;
    const convs = socialV2Ref?.conversations;
    if (!convs || typeof convs.entries !== 'function') return;
    const wakeConfigs = { ...(hasWake ? all : {}) };
    for (const [key, st] of convs.entries()) {
      if (wakeConfigs[key]) continue;
      const wc = st?.wakeConfig;
      if (!wc) continue;
      wakeConfigs[key] = {
        mode: wc.mode,
        infinite: wc.infinite,
        sleepUntil: wc.sleepUntil ?? null,
        triggers: wc.triggers,
        batchWindowMs: wc.batchWindowMs
      };
    }
    const pausedNow = socialV2Ref?.paused === true;
    const wrote = persistConfigSettings((file) => {
      file.socialV2 = file.socialV2 ?? {};
      if (!hasWake) file.socialV2.wakeConfigs = wakeConfigs;
      if (!hasPaused) file.socialV2.paused = pausedNow;
    }, '首次迁移');
    if (wrote) {
      cfgRef.socialV2 = cfgRef.socialV2 ?? {};
      if (!hasWake) cfgRef.socialV2.wakeConfigs = wakeConfigs;
      if (!hasPaused) cfgRef.socialV2.paused = pausedNow;
      log(`[config] 设置类字段已迁移进 config.json：唤醒配置 ${Object.keys(wakeConfigs).length} 条，暂停=${pausedNow}`);
    }
  } catch (error) {
    log('[config] 迁移失败（不影响运行）：' + (error?.message ?? error));
  }
}

/**
 * 从**同一次读取**里同时得到 config 与 revision（sha256 十六进制前 16 位）。
 * 关键：版本号必须描述「这份解析结果」本身。以前先 readConfigObject 再单独 readFileSync
 * 求 hash，两次读取之间若有人写盘，就会把**新版本号配给旧配置**，旧标签页的覆盖保护因此失效。
 * BOM 兼容与「顶层必须是对象」的校验沿用 readJsonSafe / readConfigObject 的口径。
 * 只回版本号，绝不回显配置内容或令牌。
 */
function readConfigSnapshot(file) {
  const raw = fs.readFileSync(file);
  const revision = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  let text = raw.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return { config: parsed, revision };
}

function readConfigObject(file) {
  const parsed = readJsonSafe(file, null, true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed;
    throw new Error(`config.json 顶层不是对象（实际是 ${kind}），已拒绝改写以免覆盖整份配置：${file}`);
  }
  return parsed;
}

// ── 原子替换/写入已抽到 src/config-store.js：renameWithRetry / atomicWriteJson / atomicWriteTextSynced / atomicWriteText ──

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

// ── 人格文件 / 仿真预设读写 helper 已抽到 src/role-store.js ─────────────────
// ROOT / STATE_DIR 由工厂注入（测试临时目录可替换）；注入上限默认 8000，启动时由
// applyRoleInjectLimit() 写入，loadConfig / 控制台更新后经访问器立即生效。
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
const {
  ROLES_DIR, PRESET_BACKUP_DIR, listRoles, roleFilePath, roleWarnings, roleSummaries,
  readRoleContent, writeRoleContent, presetSourceYaml, installedPresetYaml,
  syncInstalledPreset, readPresetPromptText, presetBackupPrefix, backupPresetFile,
  listPresetBackups, presetStatus,
} = createRoleStore({
  root: ROOT,
  stateDir: STATE_DIR,
  resolveInstalledPreset,
  synchronizePreset,
  renderPatch,
  extractPresetPrefix,
  writeText: atomicWriteText,
  getMaxInjectChars: () => roleInjectMaxChars,
});

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
/**
 * 站点 → 固定 profile 名（2026-11-12 重构）。
 * 同一个站永远复用同一个 Chrome profile：登录态只维护一份，也不再按 URL/关键词
 * 生成一次性目录（那批目录每个约 1MB 且永不回收）。
 * 名字要和 state 里已有目录对齐（douyin / X / xiaohongshu / BaiduTieba 是已登录的）。
 */

function siteProfileKeyV2(target) {
  try {
    const host = new URL(String(target || '')).hostname.toLowerCase();
    if (/(^|\.)douyin\.com$/.test(host)) return 'douyin';
    if (/(^|\.)xiaohongshu\.com$|(^|\.)xhslink\.com$/.test(host)) return 'xiaohongshu';
    if (/(^|\.)baidu\.com$/.test(host)) return 'BaiduTieba';
    if (/(^|\.)x\.com$|(^|\.)twitter\.com$/.test(host)) return 'X';
    if (ytdlpPlatform(target) === 'bilibili') return 'bilibili';
    if (/(^|\.)zhihu\.com$/.test(host)) return 'zhihu';
    if (/(^|\.)weibo\.com$|(^|\.)weibo\.cn$/.test(host)) return 'weibo';
    return 'web';
  } catch { return 'web'; }
}

// 浏览后端选择：native(现有 Chrome) / ego(ego lite) / mixed(按站点)。
// 优先级：环境变量 QQB_BROWSE_BACKEND > config.socialV2.browse.backend > native。
function browseBackendForV2(target, conf) {
  const c = conf || {};
  const b = String(process.env.QQB_BROWSE_BACKEND || (c.socialV2 && c.socialV2.browse && c.socialV2.browse.backend) || 'native').toLowerCase();
  // X 匿名模式：即使配置要求 ego，也不拿登录态真档案去刷 x.com。
  if (isXAccountHost(target) && !xAccountFetchEnabled(c)) return 'native';
  if (b === 'ego') return 'ego';
  if (b === 'mixed') {
    try {
      const host = new URL(String(target || '')).hostname.toLowerCase();
      const list = (c.socialV2 && c.socialV2.browse && Array.isArray(c.socialV2.browse.egoHosts) ? c.socialV2.browse.egoHosts : ['x.com', 'twitter.com', 'instagram.com']).map((s) => String(s).toLowerCase());
      return list.some((d) => host === d || host.endsWith('.' + d)) ? 'ego' : 'native';
    } catch { return 'native'; }
  }
  return 'native';
}

function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// 【兜底发言·内容闸】2026-11-08 事故（群 780075412，20:09:01）：
// 模型判断「没人点我、继续潜水」时把内部汇报写成了正文——
// 「后面群里只剩表情和斗图，没人接我那句『解散吧』，也没人点我，就标了已读继续潜水。」
// 46 个字正好落在兜底发言的 2~120 字窗口里，于是被原样补发到群里。
// 兜底发言只该补发「对群说的话」，不该补发「它对自己这一轮的叙述」。
// 判据只取对群发言里几乎不会出现的内部动作词，宁可漏拦也不误伤正常聊天。
// 【2026-11-12 扩展】除了「已读/潜水」这类自述，还要拦住实现细节：
// 她把「桥接、接口、日志、工作流、进程、token、seq、工具返回、自动转发、兜底」说出来，
// 在群里就是穿帮。这些一条都不许走兜底发言倒进 QQ。
const INTERNAL_NARRATION_RE = /已读|潜水|没人接我|没人点我|没人理我|群里只剩|我那句|本轮|这一轮|这轮|唤醒配置|先不接|继续观察|标了|已标|桥接|接口|日志|工作流|进程|token|会话 id|seq\d|messageId|自动转发|兜底|工具返回|我调了|调了.{0,4}工具|参数不对/;
function isInternalNarration(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return INTERNAL_NARRATION_RE.test(s);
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
const voiceListenLimits = new Map();
let voiceListenActive = 0;
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  // 每一代实际有 2 枚活令牌：基础 token + 一枚记忆槽 token（见 slotTokenOf）。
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

// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// 各提供方档位的并集，控制台按当前模型能力过滤。
// 'off' 虽然合法（关闭思考），但 QQ 聊天助手依赖思考，控制台不提供该档。
const REASONING_EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'];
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
// 【2026-11-18 修·P0】窗口从 12 降到 8。48 位令牌只要拆成 5 段（每段 10 字符）就
// 每段都短于 12，逐条检测整体落空 —— 而"拆条"正是本桥接鼓励的行为（SPACE_SPLIT_HINT），
// QQ 上拼回来就是完整令牌。8 是权衡：10 字符的一段必含 3 个 8 窗口 ⇒ 拆 5 段也命中；
// 而随机 8 位 hex 撞上已知窗口的概率约 1e-7，日常聊天不会误伤。
// 同时加一条"去掉空白与标点后再比"，堵住"同一个 token 中间插符号"的单条变形。
const TOKEN_FRAGMENT_WIDTH = 8;

function knownTokenHit(value) {
  for (const token of KNOWN_AGENT_TOKENS) {
    if (!token) continue;
    if (value.includes(token)) return true;
    if (token.length < TOKEN_FRAGMENT_WIDTH) continue;
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i += 1) {
      if (value.includes(token.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
  }
  return false;
}

/** 文本里是否出现任一已知 token 的任意 8 字符窗口。 */
function hasKnownTokenFragment(text) {
  const value = String(text ?? '');
  if (!value) return false;
  if (knownTokenHit(value)) return true;
  // 变形写法：把空白/标点/零宽全部去掉再比一次（CQ 转义、人名里的分隔符都在这类里）
  const squeezed = value.replace(/[^\w]/g, '');
  if (squeezed && squeezed !== value && knownTokenHit(squeezed)) return true;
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
// 递归补齐默认值：对象递归、数组整体替换、基础类型以 override 为准。
// 用于 socialV2 这种「子块很多、控制台只回写其中一块」的配置。
function deepMergeDefaults(base, override) {
  if (override === undefined) return base;
  // 【2026-11-14】显式 null 也视为「未设置」，落回默认值。config.json 是用户手写的，
  // 写个 "voice": null 想表达「这栏留空」，但按原样返回 null 会让下游 cfg.x.voice.tts
  // 直接 TypeError。现有代码没有任何子块依赖「null = 显式清空」的语义。
  if (override === null) return base;
  const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isPlain(base) || !isPlain(override)) return override;
  const out = { ...base };
  for (const k of Object.keys(override)) out[k] = deepMergeDefaults(base[k], override[k]);
  return out;
}

function loadConfig(file = readJsonSafe(CONFIG_JSON_FILE, null, true), { startup = true } = {}) {
  const p = CONFIG_JSON_FILE;
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
  const cfg = {
    ...file,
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
    agentPreset: file.agentPreset ?? 'qq-chat-v2',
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
      learnerPreset: 'qq-chat-v2',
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
      tools: { ...SOCIAL_TOOL_DEFAULTS },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,      // 沉睡前强制观察窗口开关：防止 AI 聊两句就潜水
        preSleepWaitMs: 180000,          // 默认沉睡前至少等待/观察 180 秒（2026-11-14 四次修：与她真实等待上限 180s 对齐；没等够就一直挡回去让她自己等，桥接不做兜底）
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
        recommendedHint: '【想睡先等一轮，别急着潜水】想潜水就调 qq_set_wake_config：光靠群里安静不算数，必须你自己 qq_wait_for_messages(purpose="messages", timeoutMs=180000) 等一轮：等到人就来接话，等满 180 秒没人说话再设潜水；没等够会被挡回来（needWait=true），挡回来就再等一轮——桥接不会替你等、也不会替你收尾，没有任何兜底通道。\n【被挡回来就再等一轮】返回 needWait=true 说明还没等够：立刻调 qq_wait_for_messages(purpose="messages", timeoutMs=180000) 等一轮——等到人就来接话，等满 180 秒都没人说话再收尾。等不到就继续等，别反复重试，也别指望桥接替你收尾。\n【设置内容】潜水时长推荐 5~60 分钟，普通消息概率 0.15；@/名字/关键词/提问/拍一拍 建议一直开着。想等某个特定的人，加 triggers.speakerIds。\n这条只供你内部参考，不要复述，也不要原样发到群里。',
        batchWindowMs: 8000,
        maxWakePerMinute: 1,
        maxWakePerHour: 12,
        // 【2026-11-13】定向唤醒（@/叫名字/拍一拍/私聊）单独配额：有人明确找她时不能因为
        // 「群里今天聊太多把额度吃满了」就不理人。两个桶分开计数，互不挤占。
        maxDirectedPerMinute: 10,
        maxDirectedPerHour: 60,
        noActionLimit: 3,
        maxWakeConfigReminders: 1   // 2026-11-14：未收尾催醒上限 2→1，重复唤醒只留一次兜底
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
        recommendedHint: '普通闲聊建议一次 1~3 条，条间 1~2 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。'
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
        unreadLimit: 200,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 20,
        wakeRecentLimit: 4,
        wakeMaxChars: 12000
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
    }
  };
  // 【2026-11-14 修·浅合并雷】上面这里是浅合并：只要控制台/手改回写了部分子块
  //（例如只提交 wake 或 send），父级默认值就整块丢失，undefined 参与运算后
  // 表现为「设置莫名失效」。改成：先拿全部默认值，再用 config 里那份递归补齐。
  // 数组整体以用户为准（关键词表写了就是写了，不与默认表拼合）。
  cfg.socialV2 = deepMergeDefaults(cfg.socialV2, file.socialV2);

  // socialV2.tools 需要与默认值深度合并：旧 config.json 若缺少新增工具开关，
  // 不能因为外层 spread 覆盖而丢失默认开关。
  cfg.socialV2.tools = normalizeSocialToolFlags(cfg.socialV2.tools);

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
    // 【2026-11-14 修·重复键】这里原来还有一份 collect 字面量，被下面 spread 之后那份覆盖，
    // 属于贴重了留下的死代码（两份内容一模一样），删掉不影响行为。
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
  if (startup && !cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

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
  if (startup) {
    roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
    if (roleInjectMaxChars !== cfg.role.maxInjectChars) log(`人格注入上限已按范围校正为 ${roleInjectMaxChars} 字符`);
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
let stateReadRetryAt = 0;
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) {
    // 【2026-11-18 修·P1】只读降级原来一旦进入就直到重启：文件被修好/退锁也不恢复，
    // 运行期新建的会话映射全在内存里。这里每分钟试着重读一次，读得动就自动解除降级。
    if (Date.now() < stateReadRetryAt) return;
    stateReadRetryAt = Date.now() + 60000;
    try {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = text.trim() === '' ? { sessions: {} } : JSON.parse(text);
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        // 只在内存里还没有映射时采用磁盘内容，别把运行期新建的映射冲掉
        if (!Object.keys(state.sessions || {}).length) state = parsed;
        stateWritable = true;
        log('✅ sessions.json 已恢复可写（只读降级解除）');
      }
    } catch { /* 还没修好，下一分钟再试 */ }
    if (!stateWritable) return;
  }
  // 【2026-11-18 修·P1】落盘失败必须只记日志、绝不外抛：原来 saveState 抛错会打断
  // 「建好 DSH 会话 → 写映射」的后半段，DSH 那边留一个孤儿会话，后续消息全对着它重试。
  try {
    atomicWriteJson(STATE_FILE, state);
  } catch (error) {
    log('⚠️ sessions.json 落盘失败（内存映射保留，稍后重试）：' + (error?.message ?? error));
  }
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 JSON：{pid, startedAt, exe}；同时兼容旧版纯 PID 文本。
// 判活四道判据见 acquireLock：端口已监听 / PID 不存在 / PID 映像不符 / 启动宽限期。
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
    const port = Number(cfg?.consolePort);
    // consolePort: 0 是测试夹具的合法写法（让系统分配端口），此时配置值不能用来探测；
    // 返回 null（未知），调用方不得把「未知」当成「没人跑」的证据。
    if (!Number.isInteger(port) || port <= 0) return null;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来返回 null（未知）：绝不能当成「端口空闲 ⇒ 没有实例」，那正是双实例的来源。
    return null;
  }
}

const LOCK_STARTUP_GRACE_MS = 120 * 1000;
const LOCK_STARTUP_RETRIES = 3;
const LOCK_STARTUP_RETRY_DELAY_MS = 2000;

/** 同步小睡：acquireLock 是同步函数，启动阶段没有可 await 的上下文。 */
function sleepSyncBlocking(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

/** 某个 PID 现在的可执行映像名（小写）；取不到返回空串。 */
function processImageNameOf(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist.exe', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /^"([^"]+)"/.exec(out.trim());
      return m ? String(m[1]).toLowerCase() : '';
    }
    return fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim().toLowerCase();
  } catch {
    return '';
  }
}

/** 读锁文件：支持新 JSON 与旧纯 PID 文本；读不到或写坏返回 null（按过期处理）。 */
function readLockRecord() {
  let raw = '';
  try {
    raw = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const rec = JSON.parse(raw);
      const pid = Number(rec?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { pid, startedAt: Number(rec?.startedAt) || 0, exe: String(rec?.exe ?? '').toLowerCase(), legacy: false };
    } catch {
      return null;
    }
  }
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, startedAt: 0, exe: '', legacy: true };
}

/** 锁文件年龄（毫秒）；stat 不到时按「很旧」处理。 */
function lockAgeMs() {
  try { return Date.now() - fs.statSync(LOCK_FILE).mtimeMs; } catch { return Number.POSITIVE_INFINITY; }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建：flag 'wx' 一次性写入完整 JSON，避免「先建空文件再写」的窗口被别的进程当成过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        exe: path.basename(process.execPath || '')
      }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;

  // ── 已有锁文件：判定它是活的还是过期。
  //
  // 2026-11-14 修：acquireLock 在启动最早期执行（main 开头），而控制台 server.listen()
  // 在上万行之后。中间这段「PID 存活 + 端口还没占」是**正常启动中状态**，旧逻辑却判它过期
  // 并删锁 —— 第二个实例就能把活实例的锁抢走：双实例抢同一条 OneBot 事件流、重复回群、
  // 互相覆盖 sessions.json。现在四道判据：
  //   ① 端口已监听         ⇒ 一定活着（最强证据，直接退出）
  //   ② PID 不存在         ⇒ 过期
  //   ③ PID 存活但映像不符 ⇒ PID 被回收给了别的程序，过期
  //   ④ 存活、端口未监听   ⇒ 可能正在启动：宽限期内退避等待，超时才判过期
  // 端口探测不出来（null）时保守退出：宁可让人手删锁，也不冒双实例的风险。
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 8) {
      console.error('[bridge] 锁判定反复失败，为避免双实例直接退出。若确认没有实例在跑，删除 ' + LOCK_FILE + ' 后重试。');
      process.exit(2);
    }
    const rec = readLockRecord();
    if (!rec) {
      // 空文件 / 坏 JSON / 非法旧格式：按过期锁处理。
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    const portInUse = consolePortInUse();
    if (portInUse === true) {
      console.error('[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ' + rec.pid + '）。若确认没有，请先停掉它或改 config.json 的 consolePort。');
      process.exit(2);
    }
    let alive = false;
    try {
      process.kill(rec.pid, 0);
      alive = true;
    } catch (error) {
      // ESRCH = 进程不存在（过期）；EPERM/未知 = 存在但碰不到，保守当存活。
      alive = error?.code !== 'ESRCH';
    }
    if (!alive) {
      console.error('[bridge] 锁文件 PID ' + rec.pid + ' 已不存在，按过期锁处理。');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    if (portInUse === null) {
      console.error('[bridge] 无法探测控制台端口占用（consolePort 未配置或探测命令不可用），而锁文件 PID ' + rec.pid + ' 仍存活。为避免双实例，本次退出。若确认其已死：删除 ' + LOCK_FILE + ' 后重试。');
      process.exit(2);
    }
    // ③ PID 回收检测：只有新格式锁才有 exe 字段，旧锁跳过（靠 ④ 的年龄兜底）。
    if (rec.exe) {
      const img = processImageNameOf(rec.pid);
      if (img && img !== rec.exe) {
        console.error('[bridge] 锁文件 PID ' + rec.pid + ' 现在属于 ' + img + '（记录为 ' + rec.exe + '），判定为 PID 回收后的过期锁。');
        try { fs.unlinkSync(LOCK_FILE); } catch {}
        if (tryCreate()) return;
        continue;
      }
    }
    // ④ 存活但端口未监听：宽限期内视为「另一个实例正在启动」。
    const age = lockAgeMs();
    if (age > LOCK_STARTUP_GRACE_MS) {
      console.error('[bridge] 锁文件 PID ' + rec.pid + ' 存活但控制台端口空闲、且锁已 ' + Math.round(age / 1000) + ' 秒未更新，按过期锁处理。');
      try { fs.unlinkSync(LOCK_FILE); } catch {}
      if (tryCreate()) return;
      continue;
    }
    if (attempt >= LOCK_STARTUP_RETRIES) {
      console.error('[bridge] 已有实例在运行（PID ' + rec.pid + '；锁在 ' + Math.round(age / 1000) + ' 秒前写入、端口尚未监听 ⇒ 它可能正在启动）。本次退出，避免双实例抢消息。若确认其已死：删除 ' + LOCK_FILE + ' 后重试。');
      process.exit(2);
    }
    console.error('[bridge] 锁文件 PID ' + rec.pid + ' 存活但控制台端口未监听（锁 ' + Math.round(age / 1000) + ' 秒前写入），等 ' + (LOCK_STARTUP_RETRY_DELAY_MS / 1000) + ' 秒后重试 ' + (attempt + 1) + '/' + LOCK_STARTUP_RETRIES + '…');
    sleepSyncBlocking(LOCK_STARTUP_RETRY_DELAY_MS);
    if (tryCreate()) return;
  }
}
function releaseLock() {
  try {
    const rec = readLockRecord();
    if (rec && rec.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* 锁文件不存在或不可读：无需释放 */ }
}

// ── 重启链路的小工具（控制台用）──────────────────────────────────────────────
const RESTART_TASK = 'QQBridge-Restart';
let restartSubmissionPending = false;
// 计划任务下发结果：schtasks 真失败时页面要能看见（桥接没被杀，所以还读得到）
const RESTART_LAUNCH_FILE = path.join(STATE_DIR, 'restart-all-launch.json');
function writeRestartLaunch(record) {
  try {
    const tmp = RESTART_LAUNCH_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(record), 'utf8');
    fs.renameSync(tmp, RESTART_LAUNCH_FILE);
  } catch {}
}
const RESTART_TRIGGER_HINT = path.join(STATE_DIR, 'restart-trigger.json');

/** 计划任务有没有注册（没注册时 /run 只会失败，提前说清楚）。 */
function restartTaskRegistered() {
  try {
    execFileSync('schtasks.exe', ['/query', '/tn', RESTART_TASK], {
      timeout: 8000, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore']
    });
    return true;
  } catch { return false; }
}

/**
 * 把一次完整重启交给计划任务。
 * trigger 会写进 state/restart-trigger.json，由 restart-all.mjs 认领，
 * 报告里就能看出这次到底是 7799 控制台还是 3100 页面点的。
 */
function armRestartTask(trigger, attempt) {
  if (restartSubmissionPending) {
    throw Object.assign(new Error('已有重启指令正在下发'), { statusCode: 409 });
  }
  atomicWriteJson(RESTART_TRIGGER_HINT, { trigger, attempt, at: Date.now() });
  restartSubmissionPending = true;
  const onResult = (error, _stdout, stderr) => {
    restartSubmissionPending = false;
    if (error) {
      const detail = String(stderr || error.message || 'schtasks 下发失败').trim().slice(0, 300);
      writeRestartLaunch({ attempt, ok: false, error: detail, at: Date.now() });
      log('控制台：安全重启指令下发失败：' + detail);
    } else {
      log('控制台：已下发安全重启全部服务（' + trigger + '）');
    }
  };
  setTimeout(() => {
    try { execFile('schtasks.exe', ['/run', '/tn', RESTART_TASK], { timeout: 15000, windowsHide: true }, onResult); }
    catch (error) { onResult(error); }
  }, 400);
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
        // 【2026-11-11 修·P2】计数过期保护。lines 是闭包里缓存的，文件被**外部清空**过
        // （例如控制台执行 writeFileSync(file,'')）时它是旧值 —— 下一次 append 立刻触发轮转，
        // 把这份只有一行的新文件改名成 .1，直接覆盖掉上一份 2000 行的备份。
        // 这里先看文件实际大小，小得离谱就重新数一遍再决定要不要转。
        let realSize = 0;
        try { realSize = fs.statSync(file).size; } catch {}
        if (realSize < 4096) {
          try { lines = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean).length; } catch { lines = 0; }
          if (lines <= maxLines) return;
        }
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
  const { resolveAtName, resolveReply, includeReply = true, includeAt = true, messageId = '', transcribeVoice = true, recordTranscripts } = options ?? {};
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
        const said = transcribeVoice
          ? (recordTranscripts?.get(seg) ?? await transcribeRecordSegment(d, messageId))
          : '';
        if (transcribeVoice) recordTranscripts?.set(seg, said);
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
      case 'ark':
      case 'json': {
        // 【2026-11-12 修·卡片读不到】原来只输出「[卡片消息]」三个字，
        // 卡片里的标题/描述/链接全被扔掉 —— 群友发 B站小程序分享，她只能回
        // 「我只看到卡片消息」。实测 SnowLuma 侧是解出 「[卡片:哔哩哔哩]」的，
        // 内容就在 data.data 那段 JSON 里，我们自己也能读。
        const card = parseShareCard(d);
        if (card) {
          const bits = [];
          if (card.title) bits.push('卡片:' + card.title);
          if (card.desc) bits.push(card.desc);
          if (card.url) bits.push('链接:' + card.url);
          out.push('[' + bits.join('｜') + ']');
          // 链接给模型看了，但自动回传那条路要拿到 URL —— 打一条日志便于排查
          if (card.url) log('[card] 解析到分享卡片：' + card.title + ' → ' + card.url);
        } else {
          out.push('[卡片消息]');
        }
        break;
      }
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
/**
 * 「这次请求是不是智能体（模型工具）发的」。
 *
 * 为什么不能只看 x-agent-token：closed-agent（管理员私聊）模式下模型**没有**会话令牌
 * （令牌只在 reserved2 的唤醒提示里下发），于是所有拿 x-agent-token 当判据的闸门
 * （暂停 / 二代总开关 / reserved2 模式隔离）在私聊里整条被跳过 —— 爸爸点了暂停，
 * 她照样能经 /api/send/* 发消息发图。MCP 端一律带 x-agent-call: 1，用它识别。
 */
function isAgentCall(req) {
  if (req?.headers?.['x-agent-call'] !== undefined) return true;
  const token = req?.headers?.['x-agent-token'];
  return typeof token === 'string' && token !== '';
}

async function main() {
  // 【2026-12-08】启动即对账：上次进程死掉可能留下 stale gpu-lease / 无人回收的 TTS。
  void reconcileVoiceState().catch(() => {});
  const cfg = loadConfig();
  function syncOwnerRelation() {
    if (emotionWritable && lockOwnerRecords(emotionStore,cfg.ownerQQ)) saveEmotionStore();
  }
  syncOwnerRelation();
  // X 抓取护栏：公开接口探测加缓存/间隔/退避；登录态账号模式默认关闭。
  const xFetchPipeline = createXFetchPipeline({ getOptions: () => xPipelineOptions(cfg) });
  const xProbeMedia = (url, opts = {}) => xFetchPipeline.probeMedia(url, opts, (u, o) => getXMediaViaFx(u, o));
  const xProbeVideo = (url, opts = {}) => xFetchPipeline.probeVideo(url, opts, (u, o) => getXVideoViaFx(u, o));
  const xTweetMediaSafe = (url, opts = {}) => {
    if (!xAccountFetchEnabled(cfg)) {
      return Promise.resolve({ ok: false, videos: [], images: [], error: 'X 登录态抓取已停用（匿名模式）', via: 'disabled' });
    }
    return xTweetMediaEgo(url, opts);
  };
  const configuredDshBaseUrl = cfg.dsh.baseUrl;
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

  // 【2026-11-11 修·P1】默认嗓子的硬保证。主人的铁律是「kobo-clean 是常驻默认嗓，
  // 学完别人/唱完歌必须切回来」，但代码里从来没有一处保证它 —— voice-switch / voice-learn
  // 都直接改全局 config，模型某轮忘了切回就永久漂移；cloneRef 指向的文件被删或改名时，
  // 回落目标是 edge 微软通用音色（听起来直接换人）。这里启动时校验一次，无效就复位并落盘。
  try {
    const t = cfg.socialV2?.voice?.tts;
    if (t && String(t.engine || '') === 'clone') {
      const DEFAULT_VOICE_REF = 'state/voices/cute77/ref.wav';
      const cur = String(t.cloneRef || '');
      const curAbs = cur ? (path.isAbsolute(cur) ? cur : path.join(ROOT, cur)) : '';
      if (!curAbs || !fs.existsSync(curAbs)) {
        const defAbs = path.join(ROOT, DEFAULT_VOICE_REF);
        if (fs.existsSync(defAbs)) {
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.socialV2 = file.socialV2 ?? {};
          file.socialV2.voice = file.socialV2.voice ?? {};
          file.socialV2.voice.tts = { ...(file.socialV2.voice.tts ?? {}), cloneRef: DEFAULT_VOICE_REF };
          atomicWriteJson(configFile, file);
          t.cloneRef = DEFAULT_VOICE_REF;
          log('[voice] cloneRef 无效（' + (cur || '空') + '），已自动复位到默认嗓子 cute77');
        } else {
          log('[voice] ⚠️ cloneRef 无效，且默认嗓子文件也不存在：' + DEFAULT_VOICE_REF);
        }
      }
    }
  } catch (error) { log('[voice] 默认嗓子校验失败：' + (error?.message ?? error)); }

  // ── 媒体缓存只保留 1 天（2026-11-12 主人要求）──────────────────────────
  // 覆盖「缓存」：B站视频、语音转写、TTS 合成、刷站截图、图集下载和 GIF 转码。
  // 明确**不碰**的东西（都是素材/资产，不是缓存）：
  //   · state/voices  嗓子库（ref.wav + ref.txt，删了就没声音）
  //   · audio/*.wav   语音库素材（qq_send_voice 的合法来源）
  //   · state/nekowhale  表情包素材（128MB，发表情要用）
  //   · 各站的 wb-profile-*  登录态
  const MEDIA_CACHE_KEEP_MS = 24 * 60 * 60 * 1000;
  function mediaCacheTargets() {
    return [
      { dir: path.join(STATE_DIR, 'bili'), label: 'B站视频' },
      { dir: path.join(STATE_DIR, 'asr', 'inbox'), label: '语音转写' },
      { dir: path.join(ROOT, 'audio', 'tts'), label: 'TTS合成' },
      { dir: path.join(STATE_DIR, 'browse-shots'), label: '刷站截图' },
      { dir: path.join(STATE_DIR, 'gallery-cache'), label: '图集下载' },
      { dir: path.join(STATE_DIR, 'gif-cache'), label: 'GIF 转码' }
    ];
  }
  function cleanupMediaCachesV2() {
    const cutoff = Date.now() - MEDIA_CACHE_KEEP_MS;
    const protectedFiles = new Set();
    try {
      const pending = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'pending-video.json'), 'utf8'));
      for (const item of Array.isArray(pending?.items) ? pending.items : []) {
        const file = String(item?.file || '').trim();
        if (file) protectedFiles.add(path.resolve(file));
      }
    } catch {}
    let removed = 0;
    let freed = 0;
    const detail = [];
    for (const t of mediaCacheTargets()) {
      let n = 0;
      let b = 0;
      try {
        if (!fs.existsSync(t.dir)) continue;
        for (const name of fs.readdirSync(t.dir)) {
          const p = path.join(t.dir, name);
          try {
            const st = fs.statSync(p);
            if (!st.isFile() || st.mtimeMs >= cutoff || protectedFiles.has(path.resolve(p))) continue;
            b += st.size;
            fs.unlinkSync(p);
            n++;
          } catch {}
        }
      } catch {}
      if (n) { removed += n; freed += b; detail.push(t.label + ' ' + n + ' 个/' + (b / 1048576).toFixed(1) + 'MB'); }
    }
    if (removed) log('[缓存] 已清理超过 1 天的媒体缓存：' + detail.join('，'));
    return { removed, freed };
  }
  try { cleanupMediaCachesV2(); } catch (error) { log('[缓存] 启动清理失败：' + (error?.message ?? error)); }
  // 每小时扫一次：文件按 mtime 判，跨天边界不必精确定时，一小时粒度够用
  try {
    const t = setInterval(() => { try { cleanupMediaCachesV2(); } catch {} }, 60 * 60 * 1000);
    if (t.unref) t.unref();
  } catch {}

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
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑话候选限频（内存态）
  const aliasWriteTimes = new Map();    // key -> [timestamp]：AI 自己记外号的限频（2026-12-04 加）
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
      enabled: isVoiceOutputEnabled(v),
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
      autoReadback: v.autoReadback !== false,
      // 情绪/风格档位表（socialV2.voice.tts.profiles）；synthesizeVoiceForV2 按它选 daily/sweet/spicy/explain，
      // 之前这里漏了字段导致整张表在合成侧永远是 undefined。
      profiles: (v.tts?.profiles && typeof v.tts.profiles === 'object' && !Array.isArray(v.tts.profiles)) ? v.tts.profiles : null
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    // 【2026-11-11 修·P2】跳过 audio/tts/：那是 TTS 合成缓存（keep=60 个），
    // 不是用户素材。原来会全部出现在 qq_list_voices 里，单次列举还要跑十几次 ffprobe。
    const files = listAudioFiles(dir).filter((fp) => {
      const rel = path.relative(dir, fp).split(path.sep).join('/');
      return !rel.startsWith('tts/');
    });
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

  // 在途发送先占用一个名额，回执后用各自的预留记录结算。
  const voiceReservations = new Map();

  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const pending = voiceReservations.get(scopeKey) ?? new Set();
    const pendingN = pending.size;
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    // 私聊豁免（主人 2026-11-09 要求）：私聊不吃分钟/小时限频，天级额度仍然保留防累计触发。
    const privateExempt = String(scopeKey).startsWith('private:')
      && (cfg.socialV2?.send ?? {}).privateExempt !== false;
    if (!privateExempt && cfgV.maxPerMinute > 0 && inMinute.length + pendingN + 1 > cfgV.maxPerMinute) {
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
    if (usedToday + pendingN + 1 > dayCap) {
      throw new Error(`语音今日额度用完了（今天最多 ${dayCap} 条${nightQuiet ? '，夜间减半' : ''}），明天再来`);
    }
    if (!privateExempt && cfgV.maxPerHour > 0 && inHour.length + pendingN + 1 > cfgV.maxPerHour) {
      throw new VoiceRateLimitError(`语音发送频率超限（每小时最多 ${cfgV.maxPerHour} 条），请稍后再试`);
    }
    const reservation = Symbol();
    pending.add(reservation);
    voiceReservations.set(scopeKey, pending);
    return (sent = false) => {
      if (!pending.delete(reservation) || voiceReservations.get(scopeKey) !== pending) return;
      if (!pending.size) voiceReservations.delete(scopeKey);
      if (sent) voiceBudgetCommit(scopeKey);
    };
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
  function sendVoiceV2(key, filePath, options = {}) {
    const assertSendAllowed = options.guard ? captureSendGuard(key, { ai: true }) : null;
    return messageSendQueue.enqueue(key, () => sendVoiceV2Now(key, filePath, options, assertSendAllowed));
  }

  async function sendVoiceV2Now(key, filePath, { audit = true, audio = null, beforePosting, songSegment = false }, assertSendAllowed) {
    const vc = voiceCfg();
    // 注意：这里**不检查** vc.enabled —— 那是「AI 能不能发语音」的开关，判定放在
    // AI 路由（/api/socialV2/send-voice）与 sendVoiceForV2 里。底层只管发，
    // 否则"默认不启用"会连操作者通道（CLI / 控制台面板 / 图形界面）一起封死。
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds, ffmpegPath: vc.ffmpegPath });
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

    const [kind, id] = sendAddressOfKey(key);
    const recordSegment = { type: 'record', data: { file: sendPath } };
    try {
      const delivery = await messageTransport.postOneBot(kind, id, [recordSegment], {
        timeoutMs: 60000, info: { kind: 'voice', preview: '[语音]' },
        beforeSubmit() {
          assertSendAllowed?.();
          beforePosting?.();
        }
      });
      if (delivery.status !== 'sent' && !(songSegment && delivery.status === 'unconfirmed')) {
        throw deliveryError(delivery);
      }
      return {
        messageId: delivery.messageId,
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
    const entry = {
      messageId: sent.messageId != null ? String(sent.messageId) : null,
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
    if (messageId == null || messageId === '') return null;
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
  // 最近一次「音色克隆失败 → 静默回退 edge 通用音色」的记录。
  // 这类降级不抛错，只是听起来"换了个人"：2026-11-01 就出现过 cloneUrl 端口写成
  // 9888（真实监听 15080）导致整段时间都在用 edge，却没有任何一处报错。
  // 所以这里留痕，并在 /api/selfcheck 里当一条不健康项报出来。
  let lastTtsDegrade = null;

  function ttsCfg() {
    // 坑（已修）：voiceCfg() 不返回 tts 字段（它只回语音发送相关项），
    // 原来从这里取 t = v.tts 永远是 undefined → engine/voice 全落默认值，
    // 配了 edge 也在跑 SAPI，表现就是「换不了声音」。必须直接读 cfg。
    const t = (cfg.socialV2?.voice?.tts) || {};
    const cloneRef = String(t.cloneRef || '');
    const activeVoiceMeta = (() => {
      if (!cloneRef) return {};
      try {
        return JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(ROOT, cloneRef)), 'ref.json'), 'utf8')) || {};
      } catch { return {}; }
    })();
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
      edgeJaVoice: String(t.edgeJaVoice || 'ja-JP-NanamiNeural'),
      pitch: String(t.pitch || '+8Hz'),
      python: String(t.pythonPath || 'F:/tts/venv/Scripts/python.exe'),
      // 声音克隆：本地 GPT-SoVITS api_v2（零样本，几秒参考音就能仿嗓子）
      cloneUrl: String(t.cloneUrl || 'http://127.0.0.1:15080/tts'),
      cloneRef,
      clonePrompt: String(t.clonePrompt || activeVoiceMeta.prompt || ''),
      clonePromptLang: String(activeVoiceMeta.promptLang || t.clonePromptLang || 'zh'),
      cloneTextLang: String(t.cloneTextLang || 'zh'),
      cloneTimeoutMs: Number(t.cloneTimeoutMs) || 180000,
      cloneFallback: t.cloneFallback !== false,
      idleStopMinutes: t.idleStopMinutes ?? 2,
      // 克隆调参：不传这些 api_v2 就走默认 top_k=15 / temperature=1，采样太抖、音色细节被抹平
      cloneTopK: Number(t.cloneTopK) || 10,
      cloneTopP: t.cloneTopP === undefined ? 0.9 : Number(t.cloneTopP),
      cloneTemperature: t.cloneTemperature === undefined ? 0.85 : Number(t.cloneTemperature),
      cloneSpeed: Number(t.cloneSpeed) || 1,
      cloneRepPenalty: Number(t.cloneRepPenalty) || 1.35,
      cloneTextSplit: String(t.cloneTextSplit || 'cut5'),
      // 语气模板：asmr_learn 学出来的 style id。填了就拿它的语速/采样参数去念，
      // 相当于「用这条 ASMR 音轨的呼吸节奏说话」。留空 = 只用内置情绪规则。
      cloneStyle: String(t.cloneStyle || ''),
      // 补呼吸（scripts/breath-inject.py）：GPT-SoVITS 合成的是「一口气念到底」，
      // 它根本不生成换气/鼻息/口水音，这几样恰恰是「像真人喘」的全部。参数调不出来，
      // 只能在声学层把真素材里剪下来的气流样本塞进停顿处。默认关闭，按需开。
      cloneBreath: t.cloneBreath === true,
      cloneBreathGain: Number(t.cloneBreathGain) || 1,
      // 7k 轻提亮：补回成品缺失的空气感，必须走白名单，否则 tc 上拿不到这两个键
      cloneBright: t.cloneBright === true,
      cloneBrightGain: t.cloneBrightGain === undefined ? 1.5 : Number(t.cloneBrightGain),
      breathDir: String(t.breathDir || 'state/asmr/breaths'),
      breathPython: String(t.breathPython || 'F:/tts/gsv/Scripts/python.exe'),
      // 掺水声（scripts/wet-inject.py）：把真素材里剪出来的吮吸/口水音按概率塞进停顿。
      // 和呼吸反过来 —— 呼吸每个停顿都要有（不换气不像人），水声偶尔一下才自然，
      // 所以它有自己的概率与更低的音量。样本库见 scripts/wet-clip.py。
      cloneWet: t.cloneWet === true,
      wetProbability: t.wetProbability === undefined ? 0.3 : Number(t.wetProbability),
      wetGain: Number(t.wetGain) || 1,
      wetDir: String(t.wetDir || 'state/asmr/wet')
    };
  }

  /** 语音自检审核参数（socialV2.voice.tts.review）；缺项由 voice-review.js 的默认值补齐。 */
  function ttsReviewCfg() {
    return { ...(cfg.socialV2?.voice?.tts?.review || {}) };
  }

  // 语种判定：GPT-SoVITS 的 text_lang 必须和文本语种一致，否则前端 G2P 会拿中文
  // 音素表去念假名，出来的是「用拼音念日语」的鬼东西。这里按字符集硬判。
  /**
   * 给合成结果补呼吸（scripts/breath-inject.py）。
   *
   * 为什么不能靠调参：GPT-SoVITS 生成的是「一路连续的人声」，它没有「换气」这个事件。
   * 真喘素材里 speechRatio 只有 0.35~0.6，也就是一半时间在吸气、在咽、在喘；合成音频
   * 0.75 以上，听起来就是一口气念到底的机器。只能在声学层把真素材里剪下来的气流样本
   * 插进停顿处。
   *
   * 失败只记日志、保留原音：补呼吸是「更好听」，不是「能不能听」，不能让它把语音搞挂。
   */
  async function injectBreaths(file, tc) {
    const script = path.join(ROOT, 'scripts', 'breath-inject.py');
    if (!fs.existsSync(script)) { log('[tts] 补呼吸跳过：找不到 ' + script); return false; }
    const breaths = path.join(ROOT, tc.breathDir);
    if (!fs.existsSync(breaths)) { log('[tts] 补呼吸跳过：呼吸样本目录不存在 ' + tc.breathDir); return false; }
    const tmp = file.replace(/\.wav$/, '.breath.wav');
    try {
      await new Promise(function (resolve, reject) {
        const ps = spawn(tc.breathPython, [script, file, '--out', tmp, '--breaths', breaths, '--gain', String(tc.cloneBreathGain || 1)], { windowsHide: true });
        let err = '';
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) { if (code === 0) resolve(); else reject(new Error('退出码 ' + code + '：' + String(err).slice(-200))); });
      });
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 2000) throw new Error('补呼吸产物为空');
      fs.renameSync(tmp, file);
      log('[tts] 已补呼吸 ' + path.basename(file));
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      log('[tts] 补呼吸失败（保留原音）：' + String(e?.message ?? e).slice(0, 160));
      return false;
    }
  }

  /**
   * 掺水声（scripts/wet-inject.py）。
   *
   * 和补呼吸同构，但节奏完全不同：呼吸每个停顿都该有（不换气就不像人），
   * 水声是「偶尔来一下」——真人不那样「啵啵啵」，放多了比机器人还假。
   * 所以这里带概率（wetProbability）、更低的音量（-15dB 那一档）、并且只放在停顿末尾
   * （紧接下一个字），因为真人的水声就出现在换气/开口那一瞬。
   */
  async function injectWet(file, tc) {
    const script = path.join(ROOT, 'scripts', 'wet-inject.py');
    if (!fs.existsSync(script)) { log('[tts] 掺水声跳过：找不到 ' + script); return false; }
    const wetDir = path.join(ROOT, tc.wetDir);
    if (!fs.existsSync(wetDir)) { log('[tts] 掺水声跳过：样本目录不存在 ' + tc.wetDir + '（先跑 scripts/wet-clip.py）'); return false; }
    const tmp = file.replace(/\.wav$/, '.wet.wav');
    try {
      await new Promise(function (resolve, reject) {
        const ps = spawn(tc.breathPython, [script, file, '--out', tmp, '--wet', wetDir,
          '--prob', String(tc.wetProbability), '--gain', String(tc.wetGain || 1)], { windowsHide: true });
        let err = '';
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) { if (code === 0) resolve(); else reject(new Error('退出码 ' + code + '：' + String(err).slice(-200))); });
      });
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 2000) throw new Error('掺水声产物为空');
      fs.renameSync(tmp, file);
      log('[tts] 已掺水声 ' + path.basename(file));
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      log('[tts] 掺水声失败（保留原音）：' + String(e?.message ?? e).slice(0, 160));
      return false;
    }
  }

  /**
   * 补呼吸/掺水声之后的统一响度归一。两个 python 后处理器内部都有 highpass + 压缩，
   * 会把整条语音压掉约 4~5dB；不补回来，听感就是「越优化越小声」。
   * 只处理克隆引擎的 .wav，失败保留原音，不影响发送。
   */
  async function normalizeLoudness(file, tc) {
    const ffmpeg = voiceCfg().ffmpegPath || path.join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe');
    if (!ffmpeg || !fs.existsSync(ffmpeg)) { log('[tts] 响度归一跳过：找不到 ffmpeg'); return false; }
    const tmp = file.replace(/\.wav$/, '.loud.wav');
    try {
      await new Promise(function (resolve, reject) {
        const ps = spawn(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '32000', '-ac', '1', '-c:a', 'pcm_s16le', tmp], { windowsHide: true });
        let err = '';
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) { if (code === 0) resolve(); else reject(new Error('退出码 ' + code + '：' + String(err).slice(-200))); });
      });
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 2000) throw new Error('响度归一产物为空');
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      log('[tts] 响度归一失败（保留原音）：' + String(e?.message ?? e).slice(0, 160));
      return false;
    }
  }

  /**
   * 统一后处理入口：breath / wet / loudnorm 一次 Python 调用完成。
   * 只在显式 needBreath / needWet 时调用；默认原音直出，不读 style 的 breath/wet。
   */
  async function applyVoicePost(file, tc, { breath = false, wet = false, bright = false } = {}) {
    const script = path.join(ROOT, 'scripts', 'voice-postprocess.py');
    if (!fs.existsSync(script)) { log('[tts] 后处理跳过：找不到 ' + script); return false; }
    const refDir = tc.cloneRef ? path.dirname(path.resolve(ROOT, tc.cloneRef)) : '';
    const perVoice = refDir ? path.join(refDir, 'breaths') : '';
    // 只用同人呼吸样本；没有就跳过，绝不回退到 state/asmr/breaths 那批外人的气流。
    const breathDir = (perVoice && fs.existsSync(perVoice)) ? perVoice : '';
    const useBreath = Boolean(breath && breathDir);
    const useWet = Boolean(wet);
    if (!useBreath && !useWet && !bright) {
      if (breath) log('[tts] 补呼吸跳过：当前嗓子没有同人 breaths/ 样本');
      return false;
    }
    const args = [script, file, '--out', file, '--seed', '0'];
    if (useBreath) args.push('--breath', '--breath-dir', breathDir, '--breath-gain', String(tc.cloneBreathGain || 0.35), '--breath-max', '2');
    if (useWet) args.push('--wet', '--wet-dir', path.join(ROOT, tc.wetDir), '--wet-prob', String(tc.wetProbability), '--wet-gain', String(tc.wetGain || 1));
    // 7k 轻提亮：补回成品缺失的空气感（实测 >4k 占比 0.147→0.162）
    if (bright) args.push('--bright', '--bright-gain', String(tc.cloneBrightGain == null ? 1.5 : tc.cloneBrightGain));
    try {
      await new Promise(function (resolve, reject) {
        const ps = spawn(tc.breathPython, args, { windowsHide: true });
        let err = '';
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) { if (code === 0) resolve(); else reject(new Error('退出码 ' + code + '：' + String(err).slice(-300))); });
      });
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size < 2000) throw new Error('后处理产物为空');
      log('[tts] 后处理完成 ' + path.basename(file) + '（breath=' + (breath ? 'on' : 'off') + ' wet=' + (wet ? 'on' : 'off') + '）');
      return true;
    } catch (e) {
      log('[tts] 后处理失败（保留原音）：' + String(e?.message ?? e).slice(0, 200));
      return false;
    }
  }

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

  // convKey::messageId → 发言人。引用回复时能把「回的是谁」翻出来（只留最近 400 条）。
  const msgSenderV2 = new Map();

  function noteInboundSenderV2(convKey, messageId, userId) {
    try {
      if (!convKey || !userId) return;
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

  // 群里只对确定的听者或最近一条明确请求生效，不把一个人的偏好套给整群。
  function mediaBlocked(key,kind,audience,claim=false) {
    if (!key?.startsWith('group:') || !emotionCfgOf(cfg).enabled) return false;
    const st=socialV2.conversations.get(key);
    const msg=audience?.seq!=null ? findV2MessageBySeq(st,Number(audience.seq)) :
      st?.recentMessages?.findLast(m=>!m.isSelf && !m.recalled);
    const uid=String(audience?.userId || msg?.userId || '');
    if (claim && audience && uid) {
      // 入队时固定听者，即使合成期间其他人插话也不能换人。
      audience.userId=uid;
      if (audience.seq==null && String(msg?.userId)===uid) audience.seq=msg.seq;
    }
    if (!uid || !emotionStore.users[key+'::'+uid]?.mediaLimits?.[kind]) return false;
    const latest=st?.recentMessages?.findLast(m=>!m.isSelf && !m.recalled && String(m.userId)===uid);
    if (!msg || !latest || msg.seq!==latest.seq || msg.recalled || msg.isSelf || String(msg.userId)!==uid ||
        !(Date.now()-msg.time<600000) || !mediaRequest(msg.plain || '',kind)) return true;
    // 一条消息的单次点播只绑定一个出站任务，同一任务合成、排队及投递时均可复查。
    const held=msg.mediaClaims?.[kind];
    if (held) return held!==audience?.mediaTask;
    if (!claim) return !!audience?.mediaTask;
    if (!audience) return true;
    audience.mediaTask??=crypto.randomUUID();
    audience.userId=uid;
    audience.seq=msg.seq;
    (msg.mediaClaims??={})[kind]=audience.mediaTask;
    return false;
  }

  function resolveReplyAudienceV2(key, { atUserId, replyToMessageId, quotedUserId, targetSeq } = {}) {
    const convKey = canonicalV2Key(key);
    const st = convKey ? socialV2.conversations.get(convKey) : null;
    const seq = Number(targetSeq);
    const target = findV2MessageBySeq(st, seq);
    const rid = String(replyToMessageId ?? '').trim();
    const at = String(atUserId ?? '').trim();
    let source = 'unknown';
    let userId = '';
    let message = null;
    if (convKey?.startsWith('private:')) {
      source = 'private';
      userId = convKey.slice('private:'.length);
    } else if (/^[1-9]\d*$/.test(at)) {
      source = 'mention';
      userId = at;
      if (String(target?.userId ?? '') === at && !target.isSelf && !target.recalled) message = target;
    } else if (rid && convKey) {
      source = 'quote';
      const found = st?.recentMessages.find((row) => String(row?.messageId ?? '') === rid);
      if (found && !found.isSelf && !found.recalled) message = found;
      userId = found
        ? String(message?.userId ?? '')
        : String(quotedUserId || msgSenderV2.get(convKey + '::' + rid)?.userId || '');
    } else if (target && !target.isSelf && !target.recalled) {
      source = 'message';
      message = target;
      userId = String(target.userId ?? '');
    }
    return { source, userId, seq: message?.seq ?? null, isOwner: !!userId && userId === String(cfg.ownerQQ ?? ''),
      ...(target ? { targetSeq: target.seq, targetId: target.messageId } : {}),
      ...(rid ? { quoteId: rid } : {}) };
  }

  /** 只有确定听者才应用对方的关系偏置。群里的主人沿用专属语气。 */
  function emotionVoiceBiasV2(convKey, opts = {}) {
    try {
      if (!convKey) return null;
      const eCfg = emotionCfgOf(cfg);
      if (!eCfg.enabled) return null;
      const now = Date.now();
      const target = String(opts?.targetUserId ?? '').trim();
      const groupOwner = convKey.startsWith('group:') && !!target && target === String(cfg.ownerQQ ?? '');
      const heat = target && !groupOwner ? personHeatOf(emotionStore, convKey, target, eCfg, now) : 0;
      const warmth = target ? personWarmthOf(emotionStore, convKey, target, eCfg, now) : 0;
      // 膈应：没到记仇的程度，但这个人让她提不起劲——声音凉一档，别等他再骂一句才降
      const chill = target && !groupOwner ? personChillOf(emotionStore, convKey, target, eCfg, now) : 0;
      const neutralGroup = convKey.startsWith('group:') && (groupOwner || !target);
      const plan = target && expressionFor(emotionStore, convKey, eCfg, target, now, groupOwner);
      const snapshot = neutralGroup ? { mood: baselineMood(eCfg) } : plan?.snapshot || snapshotOf(emotionStore, convKey, eCfg, now);
      const bias = voiceToneParams(snapshot, eCfg, { grudgeHeat: heat, warmth, chill });
      bias.targetUserId = target || null;
      if (plan && (plan.voiceProfile !== 'daily' || plan.replyStyle==='克制')) bias.voiceProfile = plan.voiceProfile;
      return bias;
    } catch {
      return null;
    }
  }

  async function sendVoiceForV2(key, voiceRef, { label = '', verify = null, readback = false, audio = null, skipBudget = false, beforePosting } = {}) {
    const vc = voiceCfg();
    if (!vc.enabled) throw new Error('语音功能已关闭（socialV2.voice.enabled=false）');
    const resolved = resolveVoicePathForV2(voiceRef);
    // 音量参数校验前置（AI 传错时给出可读错误，而不是让 ffmpeg 报奇怪的错）
    if (audio) resolveAudioProcessing({ volume: audio.volume ?? vc.defaultVolume, normalize: audio.normalize === true, loudness: audio.loudness ?? vc.loudness });
    const finishBudget = skipBudget ? null : voiceBudgetCheck(key, vc);
    let sent;
    try {
      sent = await sendVoiceV2(key, resolved.path, { guard: true, audit: true, audio, beforePosting, songSegment: skipBudget });
    } finally {
      finishBudget?.(!!sent);
    }
    if (skipBudget && confirmedMessageId({ message_id: sent.messageId }) === null) {
      return { ...sent, sendStatus: 'unconfirmed' };
    }
    recordVoiceSentV2(key, sent, label);
    log(`[voice] ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}, messageId=${sent.messageId ?? '?'})`);
    appendActivity(`${key} [voice] 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
    let readbackText = null;
    const wantReadback = readback === true;
    if (wantReadback && sent.messageId != null) {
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
  function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    return messageSendQueue.enqueue(key, () => sendStickerV2Now(key, stickerRef, options, assertSendAllowed));
  }

  async function sendStickerV2Now(key, stickerRef, options, assertSendAllowed) {
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = resolveStickerEntry(synced?.entries ?? stickerEntries, stickerRef);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const [kind, id] = sendAddressOfKey(key);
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
    await sleep(randInt(800, 2000));
    assertSendAllowed();
    const delivery = await messageTransport.postOneBot(kind, id, segments, {
      timeoutMs: 15000, info: { kind: 'sticker', preview: '[表情包]' }, beforeSubmit: ()=>{
        assertSendAllowed();
        if (mediaBlocked(key,'sticker',options.audience)) throw Error('表情授权已失效');
      }
    });
    if (delivery.status !== 'sent') throw deliveryError(delivery);
    // 更新本地使用统计
    const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return { entry: stickerForScope(updated.entry, key), messageId: delivery.messageId };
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
    // 【2026-11-11 修·P2】别只取 mediaList[0]：一条消息同时带小黄脸和图片时，
    // 收藏目标会变成那个 face，真正的图反而收藏不到。优先图片/表情，最后才退 face。
    const media = mediaList.find((m) => m && (m.kind === 'image' || m.kind === 'sticker')) || mediaList[0];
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
      const candidates = dedupeSlangCandidates(items, messages, { key });
      for (const candidate of candidates) {
        const evidence = candidate.evidence;
        if (!evidence.length) continue;
        const result = upsertSlangEntry(slangEntries, candidate.content, {
          evidence,
          countByEvidence: true,
          source: 'ai',
          scope: canonicalV2Key(key) || 'global',
        });
        if (result.created) added += 1; else updated += 1;
        if (shouldQueueSlangResearch(result.entry, result.previousCount, thresholds)) {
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
      const errText = String(error?.message ?? error);
      if (/未正常完成：blocked/.test(errText)) {
        // 学习输入被运行时安全策略拦截：内容问题，不是会话问题。会话保留，窗口推进，跳过这一批。
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        saveSlangStore();
        log(`黑话提取跳过 (${key}): 本批内容被安全策略拦截，已丢弃该批，会话保留`);
      } else {
        if (/session|not found|404|会话(不存在|已失效|已关闭)/i.test(errText)) {
          invalidateSlangLearnerSession();
        }
        log(`黑话提取失败 (${key}):`, errText);
      }
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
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
      const seenResearch = new Set();
      for (const r of results) {
        const contentKey = normalizeSlangContentKey(r.content);
        if (!contentKey || seenResearch.has(contentKey)) continue;
        seenResearch.add(contentKey);
        const target = targets.find((e) => normalizeSlangContentKey(e.content) === contentKey);
        const entry = target && slangEntries.find((e) => e.id === target.id
          && normalizeSlangScope(e.scope) === normalizeSlangScope(target.scope));
        if (!entry) continue;
        // 排队期间被人工改成 manual / 已确认 / 已拒绝的条目，研究结果不得覆盖。
        if (entry.source === 'manual' || entry.status !== SLANG_STATUS.CANDIDATE) {
          log(`黑话研究：${r.content} 已被人工处理，保留原条目`);
          continue;
        }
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
        if (Array.isArray(r.sources) && r.sources.length) {
          const mergedSources = [...new Set([...(Array.isArray(entry.sources) ? entry.sources : []), ...r.sources.map((s) => String(s ?? '').trim()).filter(Boolean)])];
          entry.sources = mergedSources.slice(-10);
        }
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

  // AI 自己往外号表里记一条的限频：外号会原样进提示词，不设限等于给它一个刷自己上下文的入口。
  function allowAliasWrite(key) {
    const now = Date.now();
    const arr = (aliasWriteTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 8;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    aliasWriteTimes.set(key, arr);
    return true;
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

  // 上下文相关性缓存：群唤醒、黑话注入共用同一次梗百科预查（同一会话状态只查一次）。
  const chatRelevanceCache = createRelevanceCache({ prefetchMeme: (text) => memePrefetchText(text), max: 32 });
  function resolveChatRelevance(key = '') {
    try {
      const scopeKey = canonicalV2Key(key) || String(key || '');
      const st = getSocialV2State(key);
      return chatRelevanceCache.resolve({ key: scopeKey, currentKey: scopeKey, messages: unreadMessagesV2(st) });
    } catch (error) {
      log('[上下文相关性] 跳过（' + ((error && error.message) || error) + '）');
      return null;
    }
  }

  function withSlangContext(promptText, currentKey = '', opts = {}) {
    const now = new Date();
    const timeLine = `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (currentMode === 'closed-agent' && currentKey === `private:${String(cfg.ownerQQ ?? '')}`) {
      const st = getSocialV2State(currentKey);
      parts.push(`【管理员私聊工具】key="${currentKey}"；【会话令牌】${st.agentToken}。查看或发送收藏表情、调用 qq_selfcheck 时带上此 key 和 token。用 qq_get_group_members 查允许访问的群时，保留这组 key 和 token，另外填 groupId。`);
    }
    // 收尾提醒这类只有几百字的短提示词不需要群语境：再灌一遍 8 条黑话（约 800 字）纯属白烧 token。
    if (cfg.slang?.enabled !== false && !opts.skipSlang) {
      const slangMax = cfg.slang?.injectMax ?? 8;
      let preferredSlangIds = null;
      // 只有群会话做相关性挑选；私聊保持旧的全量已确认黑话行为。
      if (String(currentKey).startsWith('group:')) {
        try {
          const relevance = resolveChatRelevance(currentKey);
          const picked = pickRelevantSlang(slangEntries, relevance, { max: slangMax, currentKey });
          if (picked.ids.length) preferredSlangIds = picked.ids;
        } catch { preferredSlangIds = null; }
      }
      const block = preferredSlangIds
        ? buildSlangContext(slangEntries, slangMax, currentKey, { preferredIds: preferredSlangIds })
        : buildSlangContext(slangEntries, slangMax, currentKey);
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
  // 新版 Harness 将目录移到了 models/catalog。仅在接口缺失时尝试旧版。
  async function fetchModelCatalog() {
    for (const method of ['models.catalog', 'session.modelCatalog', 'session.models']) {
      const last = method === 'session.models';
      try {
        const reply = await api.callUnary(method, {});
        const code = reply?.result?.error?.code;
        if (!last && (code === 'rpc/method-not-found' || code === method.replace('.', '/') + '/not-found')) continue;
        return reply;
      } catch (error) {
        if (last || !/^(?:404\b|transport failure for \S+: HTTP 404\b)/i.test(String(error?.message ?? error))) throw error;
      }
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // 该回合有已发、排队或未确认的工具投递，禁止整段兜底。
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”
  // 【跨重启保留 2026-11-17】onPersist 让 tracker 每次来源变化就通知去抖落盘（见 saveReplyOrigins）。
  // 没有这一层，桥接一重启「这一轮是群里叫醒的」这条证据就没了，正文会被当成桌面手打丢掉。
  const replyOrigins = createReplyOriginTracker({
    recentPerSession: 20,
    // 待处理投递只留 15 分钟：覆盖「已投递、turn 还没开始就重启」这段空窗即可，
    // 再久就不是重启窗口，而是历史垃圾了。
    pendingTtlMs: 15 * 60 * 1000,
    pendingLimit: 32,
    onPersist: () => scheduleSaveReplyOrigins()
  });
  const v2LastTurnEndAt = new Map();
  const canReplyToQQ = (origin) => Boolean(origin && !origin.silent);

  async function submitBridgePrompt(sessionId, content, opts = {}) {
    const requestId = crypto.randomUUID();
    replyOrigins.register(requestId, {
      sessionId, silent: Boolean(opts.silent), wakeReason: opts.wakeReason ?? '', at: Date.now(),
      farewell: Boolean(opts.farewell), wakeFollowup: Boolean(opts.wakeFollowup)
    });
    try {
      const result = await api.sessions.prompt({ sessionId, mode: 'queue', requestId, content });
      if (!result?.result?.ok) replyOrigins.reject(requestId);
      return result;
    } catch (error) {
      replyOrigins.reject(requestId);
      throw error;
    }
  }
  const toolCallNames = new Map(); // sessionId -> Map<callId, {name, started}>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  function pendingWakeKeyOf(key, scope) {
    return slotKeyForScope(baseKeyOfConv(key), scope || 'guest');
  }
  // 清理时把基础 key 与槽一起收掉：退役/重置走的是基础 key，
  function releasePendingWakeKey(key) {
    const base = baseKeyOfConv(key);
    pendingWakeKeys.delete(String(key ?? ''));
    pendingWakeKeys.delete(base);
    pendingWakeKeys.delete(base + GUEST_SLOT_SUFFIX);
  }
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
  const GROUP_WAIT_BATCH_MS = 4000;
  const GROUP_REPLY_WAIT_MAX_MS = 6000;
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
  const sessionCreation = createSessionCreation({ promises: sessionPromises });
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // 快照重放和实时事件共用同一组会话锁与持久化游标。
  const {
    eventSeq, deliveryCursors, deliveryLocks, pendingDeliveryReplays, runWithDeliveryLock,
    saveDeliveryCursors, markTurnStarted, markTurnDelivered, forgetDeliveryCursor, markTurnForRetry,
  } = createMessageCursors({
    file: path.join(STATE_DIR, 'delivery-cursors.json'), reverse, readJsonSafe, atomicWriteJson, log,
  });

  // ── 回复来源落盘（跨重启） ─────────────────────────────────────────────
  // 为什么必须有：origin 以前只活在内存里，桥接一重启，重放快照时 submitted 已空 →
  // origin=null → 收尾转发 / 发送工具 / 重连补发一起判「未确认来自 QQ」，正文被静默丢掉
  // （2026-11-17 19:45:07 group:780075412 那条就是这么没的）。这里把在途轮与最近完成的轮
  // 落到 state/reply-origins.json，启动时水合回去；只落白名单字段，不落 token、不落正文。
  const REPLY_ORIGIN_FILE = path.join(STATE_DIR, 'reply-origins.json');
  const REPLY_ORIGIN_TTL_MS = 12 * 60 * 60 * 1000;
  const REPLY_ORIGIN_MAX_SESSIONS = 200;
  const PENDING_SUBMIT_TTL_MS = 15 * 60 * 1000;
  const PENDING_SUBMIT_LIMIT = 32;
  let replyOriginTimer = null;
  let replyOriginLastJson = '';

  function loadReplyOrigins() {
    const raw = readJsonSafe(REPLY_ORIGIN_FILE, null);
    if (!raw || typeof raw !== 'object') return;
    const cutoff = Date.now() - REPLY_ORIGIN_TTL_MS;
    const fresh = (value) => (Number(value?.at) || 0) >= cutoff;
    // TTL 先过滤：隔夜的轮不该在重启后被拿来兜底。
    const open = {};
    for (const [sid, rec] of Object.entries(raw.open ?? {})) {
      if (!sid || !rec || typeof rec !== 'object' || !fresh(rec.origin)) continue;
      open[sid] = rec;
    }
    const recent = {};
    for (const [sid, list] of Object.entries(raw.recent ?? {})) {
      if (!sid || !Array.isArray(list)) continue;
      const kept = list.filter((item) => fresh(item?.origin));
      if (kept.length) recent[sid] = kept;
    }
    // 待处理投递按自己的 TTL 过滤（15min），比 open/recent 的 12h 短得多。
    const pending = [];
    for (const item of Array.isArray(raw.pending) ? raw.pending : []) {
      if (!item || typeof item !== 'object') continue;
      const at = Number(item.at) || 0;
      if (!item.rpcId || !item.sessionId || at < Date.now() - PENDING_SUBMIT_TTL_MS) continue;
      pending.push(item);
    }
    replyOrigins.hydrate({ open, recent, pending });
  }

  function saveReplyOrigins() {
    if (replyOriginTimer) {
      clearTimeout(replyOriginTimer);
      replyOriginTimer = null;
    }
    try {
      const { open, recent, pending } = replyOrigins.exportState();
      const cutoff = Date.now() - REPLY_ORIGIN_TTL_MS;
      const fresh = (value) => (Number(value?.at) || 0) >= cutoff;
      const liveOpen = {};
      const liveRecent = {};
      // 只记还绑着的槽（reverse 里没有的会话已重置/解绑，没必要留着）。
      for (const [sid, rec] of Object.entries(open)) {
        if (!reverse.has(sid) || !fresh(rec?.origin)) continue;
        liveOpen[sid] = rec;
      }
      for (const [sid, list] of Object.entries(recent)) {
        if (!reverse.has(sid)) continue;
        const kept = (Array.isArray(list) ? list : []).filter((item) => fresh(item?.origin));
        if (kept.length) liveRecent[sid] = kept;
      }
      const sids = Object.keys({ ...liveOpen, ...liveRecent });
      if (sids.length > REPLY_ORIGIN_MAX_SESSIONS) {
        // 超上限：open 的轮优先保住，其余按最近时间截断，避免文件无限长。
        const recentAtOf = (sid) => Math.max(
          Number(liveOpen[sid]?.origin?.at) || 0,
          ...(liveRecent[sid] ?? []).map((item) => Number(item?.at) || 0)
        );
        const keep = new Set(Object.keys(liveOpen).slice(0, REPLY_ORIGIN_MAX_SESSIONS));
        for (const sid of sids.sort((a, b) => recentAtOf(b) - recentAtOf(a))) {
          if (keep.size >= REPLY_ORIGIN_MAX_SESSIONS) break;
          keep.add(sid);
        }
        for (const sid of sids) {
          if (keep.has(sid)) continue;
          delete liveOpen[sid];
          delete liveRecent[sid];
        }
      }
      // 待处理投递：只留还在 TTL 内、且会话仍绑定的最近若干条（已是白名单字段）。
      const livePending = [];
      for (const item of Array.isArray(pending) ? pending : []) {
        if (!item?.rpcId || !reverse.has(item.sessionId)) continue;
        if ((Number(item.at) || 0) < Date.now() - PENDING_SUBMIT_TTL_MS) continue;
        if (livePending.length >= PENDING_SUBMIT_LIMIT) break;
        livePending.push(item);
      }
      const payload = { version: 1, savedAt: Date.now(), open: liveOpen, recent: liveRecent, pending: livePending };
      const json = JSON.stringify(payload);
      if (json === replyOriginLastJson) return; // 内容没变就不写（防写放大）
      replyOriginLastJson = json;
      atomicWriteJson(REPLY_ORIGIN_FILE, payload);
    } catch (error) {
      // 写不进去只丢「重启后认回来源」这一层，绝不影响主链路。
      log('回复来源落盘失败（重启后可能丢一轮来源）：' + (error?.message ?? error));
    }
  }

  function scheduleSaveReplyOrigins() {
    if (replyOriginTimer) return;
    replyOriginTimer = setTimeout(() => {
      replyOriginTimer = null;
      saveReplyOrigins();
    }, 800);
    replyOriginTimer.unref?.();
  }

  // 必须早于 connectDsh 的首帧快照，否则水合还没生效就先重放了。
  loadReplyOrigins();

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
      if (reverse.has(sessionId)) {
        const records = snapshot.records ?? [];
        const replayed = replyOrigins.snapshot(sessionId, records);
        const recoveredTurn = replyOrigins.restore(sessionId, replayed.open, records.length === 0);
        const openId = replayed.open?.id ?? recoveredTurn;
        if (openId) rebuildInFlightCollector(sessionId, records, openId);
      }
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
  function rebuildInFlightCollector(sessionId, records, openId) {
    const events = records.map(entry => entry?.type === 'event' ? entry.event : entry);
    const start = events.findLastIndex(event => event?.type === 'turn/start' && String(event.data?.turn) === openId);
    const collector = createTurnCollector();
    collector.push({ type: 'turn/start', data: { turn: openId } });
    const cursor = deliveryCursors.get(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    if (cursor?.inflightTurn === openId) {
      if (cursor.sentByTool) sendToolSucceededSessions.add(sessionId);
      if (cursor.pendingSends?.length) pendingSendToolCalls.set(sessionId, new Set(cursor.pendingSends));
    }
    for (const event of events.slice(start + 1)) {
      if (!event || (event.data?.turn != null && String(event.data.turn) !== openId)) continue;
      if (event.type === 'assistant/message') collector.push(event);
      trackSendToolEvent(sessionId, event);
    }
    if (cursor?.inflightTurn === openId) saveTurnSendState(sessionId);
    collectors.set(sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「DSH 重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn/end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(sessionId)) {
      // 起点往前挪到「租约只剩 RESTORED_TURN_GRACE_MS」的位置：恢复出来的回合只再忙一小段。
      v2TurnStartAt.set(sessionId, Date.now() - (TURN_BUSY_LEASE_MS - RESTORED_TURN_GRACE_MS));
    }
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${openId}）`);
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
  // 【2026-11-14】启动时间观测：控制台要回答「它什么时候被拉起来的」「起来花了多久」。
  // PROCESS_STARTED_AT 在模块求值时定下（早于 acquireLock），dshReadyAt 记录首次连上 DSH 的时刻。
  const PROCESS_STARTED_AT = Date.now();
  let dshReadyAt = 0;
  // 控制台顶部的「启动于 HH:mm:ss · 已运行 2h13m」就吃这一份快照。
  function bootSnapshot() {
    const now = Date.now();
    return {
      startedAt: PROCESS_STARTED_AT,
      serverTime: now,
      uptimeMs: Math.max(0, now - PROCESS_STARTED_AT),
      dshReadyAt: dshReadyAt || null,
      dshPort: (() => {
        if (!dshReady) return null;
        try {
          const endpoint = new URL(api.resolveBase());
          return ['localhost', '127.0.0.1'].includes(endpoint.hostname) ? Number(endpoint.port) || null : null;
        } catch { return null; }
      })(),
      readyInMs: dshReadyAt ? Math.max(0, dshReadyAt - PROCESS_STARTED_AT) : null,
      pid: process.pid
    };
  }
  // 【2026-11-13】DSH 到底连上过没有。冷启动（桌面版压根没开）和真重启是两回事：
  // 后者值得提示「重启中」，前者对群友来说只是机器人抽风，每 30 秒弹一句纯属刷屏。
  let everDshReady = false;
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
  const QUEUE_HINT_COOLDOWN_MS = 600_000; // 10 分钟（原来 30 秒，群里被刷爆了）
  // 排队超过这么久的消息不再补投：几小时前的群聊早已翻篇，一次性吐 50 条只会刷屏。
  const QUEUE_MAX_AGE_MS = 30 * 60 * 1000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // 「DSH 重启中，消息已排队」提示：按会话冷却，避免恢复前后的多条消息各提示一次。
  // 【2026-11-13 优化】两条收紧（爸爸只开网关不开 DSH 时群里被这串东西刷屏，实测 24 条）：
  //   ① 冷却 30 秒 → 10 分钟；
  //   ② 群里且 DSH **从没连上过**（everDshReady=false，即桌面版没启动）→ 一句都不发，
  //      只记日志。那是「没开」不是「重启」，跟群友解释也没用，静默排队即可；
  //      私聊照常提示一次，毕竟那是爸爸自己在等。
  const sendQueueHintOnce = async (key) => {
    const k = String(key);
    if (!everDshReady && k.startsWith('group:')) {
      log(`[queue] ${k} DSH 未启动，消息静默入队（不提示）`);
      return;
    }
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
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason, wakeFollowup: opts.wakeFollowup, scope: opts?.scope ?? 'guest', at: Date.now() });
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
              syncOwnerRelation();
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
    // 主人私聊（reserved2）单独挂完全体预设；装不上时退回二代安全预设，绝不回退到 DSH 默认（那会带本地工具）。
    if (mode === 'reserved2' && cfg.ownerQQ != null && key === `private:${cfg.ownerQQ}`) {
      const owner = resolvePresetName(PRESET_NAMES.ownerV2, { strict: true });
      if (owner) return owner;
      log(`⚠️ 主人私聊预设 ${PRESET_NAMES.ownerV2} 不在 DSH 可用清单，退回二代安全预设`);
    }
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    // QQ 模式按各自的发言协议选择已知的公共预设。注册成功不能证明自定义预设适合公开会话。
    const safePreset = mode === 'reserved2' ? PRESET_NAMES.v2 : PRESET_NAMES.v1;
    const configured = mode === 'reserved2' ? cfg.socialV2?.agentPreset : cfg.agentPreset;
    if (configured && configured !== safePreset) {
      log(`⚠️ ${mode} 的公开 QQ 会话忽略不兼容的预设，使用 ${safePreset}`);
    }
    return resolvePresetName(safePreset, { strict: true }) || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    key = baseKeyOfConv(key);
    const m = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', currentMode === 'closed-agent' ? cfg.ownerQQ : null, PRESET_POLICY_REV]);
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
   * 移出白名单的会话需要释放残留的发送记录。
   */
  function forgetConversationCaches(key) {
    activeWaits.delete(key);
    activeWaits.delete(`${key}/reply`);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    turnNoticeTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    // 2026-11-09 修复：本函数的注释一直宣称「所有撤销/退役映射的路径都必须调用它」，
    // 但按 key 记账的语音额度、黑话窗口、提取冷却、最后发言人这几张表从来没在这里清过。
    // 后果：会话退役后这些条目常驻内存（长跑进程慢性泄漏），而且若同一会话重建，
    // 它会**继承旧的语音日额度计数**，表现为「刚重置就提示今天额度用完了」。
    const variants = new Set([String(key ?? '')]);
    const base = baseKeyOfConv(String(key ?? ''));
    if (base) variants.add(base);
    const canon = canonicalV2Key(base);
    if (canon) variants.add(canon);
    for (const k of variants) {
      if (!k) continue;
      voiceReservations.delete(k);
      voiceSendTimes.delete(k);
      voiceDayCounter.delete(k);
      slangWindows.delete(k);
      slangExtractionCooldowns.delete(k);
    }
  }

  // 真正干活的是 retireSessionOne（只管传进来的那一个槽）；retireSession 负责把 base 与 #guest 一起清。
  function retireSessionOne(key, expected, { preserveConversation = false, keepStoredLog = false } = {}) {
    const sessionId = state.sessions[key];
    // 2026-11-05 审计修复：并发场景下这个调用可能晚于「另一个调用刚建好新会话」。
    // 旧代码无条件 delete，会把刚接上的新映射抹掉（表现为会话反复重建、回复成段丢失）。
    // 传了 expected 就只在映射仍是那一代时才退役；不传保持旧行为。
    if (expected !== undefined && sessionId !== expected) {
      log(`跳过退役 ${key}：映射已换代（期望 ${expected}，实际 ${sessionId ?? '空'}）`);
      return false;
    }
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    if (!preserveConversation) forgetConversationCaches(key);
    if (!sessionId) return true;
    reverse.delete(sessionId);
    replyOrigins.forget(sessionId);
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
    if (!preserveConversation) {
      clearSocialV2Timers(key);
      cancelSocialTimers(key);
    }
    disarmPendingWakeLease(key);
    releasePendingWakeKey(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      // 轮换保留聊天的唤醒条件，但下一次实际投递仍要恢复群设定和人格卡。
      st.needsSessionBootstrap = preserveConversation;
      if (!preserveConversation) {
        st.bootstrapSent = false;
        st.modelSeenSeqs = new Set();
      }
    }
    saveState();
    saveSocialV2State();
    if (!keepStoredLog) stopRetiredSessionWork(sessionId, key);
    if (!preserveConversation) log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
    return true;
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
  function retireSession(key, expected) {
    const base = baseKeyOfConv(key);
    const guestSlot = slotKeyForScope(base, "guest");
    retireSessionOne(key, expected);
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
          // 【2026-11-13】超过 QUEUE_MAX_AGE_MS 的直接丢：DSH 关几小时再打开时，
          // 一次性补投几十条陈年消息只会把群刷爆，而且上下文早过时了。
          if (item && item.at && Date.now() - item.at > QUEUE_MAX_AGE_MS) {
            log(`补投跳过过期消息 ${key}（${Math.round((Date.now() - item.at) / 60000)} 分钟前入队）`);
            continue;
          }
          try {
            const [kind, idStr] = baseKeyOfConv(key).split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              // 2026-11-05 审计修复：原来直接 continue，条目既不重排也不计失败，
              // 就这么从内存队列里蒸发 —— 模式切换窗口内的唤醒静默消失。
              // 放回队列（当前项 + 剩余项），等下一轮 flush 再试。
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              failed += 1;
              break;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason, wakeFollowup: item.wakeFollowup, scope: item.scope });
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
      found = await discoverDshBaseUrl({
        current: previous,
        log,
        // 只认带齐 QQ 公开预设的实例：本机可能另有 `dsh web` 实例在跑，
        // 它响应探活但没有 qq-chat-v2，连上去会让所有唤醒被 fail-closed 拒绝。
        requiredPresets: [...new Set([PRESET_NAMES.v1, PRESET_NAMES.v2])],
      });
    } catch (error) {
      log('DSH 端点自愈异常:', error?.message ?? error);
      return false;
    }
    if (!found || found === previous) return false;
    api.rebind(found);
    dshPresetIds = []; // 换了实例，旧的 preset 清单作废，让 checkDsh 重新拉
    dshDefaultPreset = ''; // 默认 preset 同样作废，待新实例的清单/设置重新判定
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
        dshReadyAt = Date.now();
        if (!everDshReady) log('[queue] DSH 首次连上，之后离线才提示「重启中」');
        everDshReady = true;
        lastMode = currentMode;
        log(`DSH 已就绪（模式: ${currentMode}）`);
        if (currentMode === 'reserved2') {
          // 首次确定模式为 reserved2 后再恢复持久化的有限睡眠定时器，
          // 避免在 initial chat 模式下设置定时器导致 timeout 唤醒被模式守卫吞掉。
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          // 【2026-11-12】设置类字段统一进 config.json：启动时把当前生效值迁移过去（只补缺，不覆盖）。
          migrateSettingsToConfigV2(cfg, socialV2);
          log('桥接模式已确定为 reserved2，恢复有限睡眠定时器');
        }
        syncHotTrendTimer();
        try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }
        // DSH 恢复后，把离线期间攒下的黑话学习窗口补触发
        for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
      } else if (currentMode !== lastMode) {
        syncHotTrendTimer();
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
      syncHotTrendTimer();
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
    // 最近一次真正收到「他人消息」事件的时间（毫秒）。钩子看门狗据此对比“群里最新消息 vs 实际上报”。
    // 只在 sender≠self 的 message 事件里更新（心跳/自身回声不计）。
    lastChatAt: 0,
  };
  /** 钩子看门狗实例（startHookWatchdog 里创建；/api/status 只读它的 snapshot）。 */
  let hookWatchdogRef = null;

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

  /**
   * SnowLuma 钩子看门狗：检测“消息上报通道静默死亡”（心跳活着、群里却收不到上报），
   * 默认自动重启 SnowLuma 并告警。见 docs/guides/SNOWLUMA-FROZEN.md。
   * 合规：只读探测无碍；autoRestart 属程序化启停 SnowLuma，触碰 L6/EULA 保守立场 → 做成配置开关。
   */
  function startHookWatchdog() {
    const wd = cfg.snowluma?.hookWatchdog || {};
    if (wd.enabled === false) { log('SnowLuma 钩子看门狗：配置已禁用（snowluma.hookWatchdog.enabled=false）'); return; }
    // 启动宽限：刚启动时还没收到任何 message 事件，lastChatAt 若为 0 会被误判为“滞后巨大”。
    // 以启动时刻为基线，之后靠真实 message 事件推进；钩子若真死，T_qq 继续走而 lastChatAt 冻结，滞后会自然超阈值。
    if (!snowlumaHealth.lastChatAt) snowlumaHealth.lastChatAt = Date.now();
    hookWatchdogRef = createHookWatchdog({
      httpUrl: String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000'),
      accessToken: cfg.snowluma?.accessToken || '',
      getGroupIds: () => (cfg.allow?.groups || []),
      getLastChatAt: () => snowlumaHealth.lastChatAt,
      getSelfId: () => selfUserId || '',
      cfg: wd,
      log: (m) => log(m),
      onAlert: (info) => log('[hook-watchdog] 告警：' + info.action + ' - ' + info.reason),
      spawnRestart: () => new Promise((resolve, reject) => {
        const script = path.join(ROOT, 'scripts', 'restart-snowluma.ps1');
        try {
          const ps = spawn('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
          ps.stdout?.on('data', () => {});
          ps.stderr?.on('data', (d) => log('[hook-watchdog] ' + String(d).trim()));
          ps.on('error', reject);
          ps.on('exit', (code) => { log('[hook-watchdog] restart-snowluma.ps1 exit=' + code); code === 0 ? resolve() : reject(new Error('exit ' + code)); });
        } catch (e) { reject(e); }
      }),
    });
    hookWatchdogRef.start();
    log('SnowLuma 钩子看门狗已启用（间隔 ' + ((wd.intervalMs || 90000) / 1000) + 's，autoRestart=' + (wd.autoRestart !== false) + '）');
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  // 管理命令和控制台共享同一条清理路径，调用者负责选定对应的会话槽。
  async function resetConversation(key, oldSessionId) {
    sessionEpoch++;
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
    releasePendingWakeKey(key);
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
  }

  function resetChatWorkspace() {
    // 本地清理只在「备份 + 列表 + 停 + 归档」全部成功之后才由 runWorkspaceReset 调用：
    // 失败时映射、令牌、待办与活动日志一律原样保留，页面能看清哪一步没成。
    const clearLocal = () => {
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
      seenMessageIds.clear();
      inboundMessages.clearHistory();
      clearRecentSentTexts();
      outboundMessageLedger.clear();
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
      pendingDeliveryReplays.clear();
      if (deliveryCursors.size) {
        deliveryCursors.clear();
        saveDeliveryCursors();
      }
      collectors.clear();
      sendToolSucceededSessions.clear();
      pendingSendToolCalls.clear();
      v2TurnStartAt.clear();
      toolCallNames.clear();
      saveState();
      try { fs.writeFileSync(ACTIVITY_LOG, ''); } catch {}
    };
    return runWorkspaceReset({
      api,
      unwrap,
      withTimeout,
      timeoutMs: DSH_CONTROL_TIMEOUT_MS,
      isUnderState: cwd => isWorkspaceStatePath(cwd, STATE_DIR),
      backup: () => { backupLocalFile(SOCIAL_V2_FILE); },
      clearLocal,
      bumpEpoch: () => {
        sessionEpoch++;
        // 持久化代际：跨重启连续，语音任务拿它判「是不是同一代工作区」
        state.workspaceEpoch = workspaceEpochValue() + 1;
        // 旧一代的语音任务不许跨代发：队列与落盘记录一起作废
        pendingVoiceRecovery = [];
        singOutbox.clear();
        try { voiceOutbox.clear('工作区已清空'); } catch {}
      },
      log
    });
  }

  function startConsoleServer() {
    const port = cfg.consolePort ?? 3100;
    // 控制台鉴权：优先用 config.consoleToken，未配置则自动生成并持久化，不再默认无鉴权。
    // 使用 let 以便控制台内手动修改令牌后热更新。
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
    // 仅保留最近一次由本机启动器申请的短期登录码。
    let desktopLogin = null;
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
      return tokenEq(token, slotTokenOf(st.agentToken, 'owner'))
        || tokenEq(token, slotTokenOf(st.agentToken, 'guest'));
    };
    function v2SessionInterjectionError(req, key, body) {
      // MCP 与控制台共用传输令牌，工具请求中的 force 不能证明操作者授权外发。
      const token = String(req.headers['x-agent-token'] || body?.token || '');
      if (!token && !isAgentCall(req)) return null; // 控制台手动发送
      let sourceSlot;
      if (token) {
        for (const [sourceKey, st] of socialV2.conversations) {
          if (!convTokenOk(st, token)) continue;
          sourceSlot = slotKeyForScope(sourceKey, 'guest');
          break;
        }
      } else if (currentMode === 'closed-agent' && key === `private:${cfg.ownerQQ ?? ''}`) {
        // 旧版无会话令牌工具只能认本模式唯一的 QQ 会话。
        sourceSlot = key;
      }
      const sid = sourceSlot && state.sessions[sourceSlot];
      if (sid && isCurrentSession(sourceSlot, sid)
          && canReplyToQQ(replyOrigins.current(sid))) return null;
      return '当前轮次未确认来自 QQ，回复请留在 DSH 会话里。需要手动发到 QQ 时，请用桥接控制台发送。';
    }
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
     * 【单槽 2026-10-29】一个会话只留一份轻量记忆：管理员桶/群友桶不再分家。
     * 判别顺序（令牌优先于显式 scope，见 src/group-memory.js 的 memoryScopeForToken）：
     *  - 有 agent 令牌（MCP 工具 / 智能体调用）→ **只认 guest**，显式 scope 一律忽略，
     *    否则群友槽那一路只要在 body 里写 scope=owner 就能读写管理员记忆；
     *  - 没有 agent 令牌（控制台运维通道，凭 consoleToken）→ 认显式 scope，缺省 guest。
     */
    const memoryScopeFor = (key, token, explicit) => groupMemoryPolicy.memoryScopeForToken(token, explicit);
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

    function emotionGroupKeys() {
      const allowedGroups = cfg.allow?.group ?? cfg.allow?.groups;
      const keys = new Set((Array.isArray(allowedGroups) ? allowedGroups : []).map((id) => canonicalV2Key('group:' + id)).filter(Boolean));
      for (const key of Object.keys(emotionStore.convs)) if (key.startsWith('group:')) keys.add(key);
      for (const user of Object.values(emotionStore.users)) if (user.convKey?.startsWith('group:')) keys.add(user.convKey);
      return [...keys].filter((key) => canonicalV2Key(key) === key && v2SessionAllowed(key));
    }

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

    function clearGroupSessions() {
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
    }

    function voiceProfileGuard(req, bodyKey, searchParams = null) {
      const key = String(bodyKey ?? searchParams?.get('key') ?? '').trim();
      const agentCall = Boolean(req.headers['x-agent-token']);
      if (agentCall && !voiceCfg().enabled) return { error: '语音功能已关闭', status: 403 };
      if (agentCall && !key) return { error: 'key 不能为空', status: 400 };
      if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) return { error: 'agent token 无效', status: 403 };
      if (agentCall && !v2SessionAllowed(key)) return { error: '目标不在当前模式允许范围内', status: 403 };
      if (agentCall && !v2ToolEnabled('sendVoice')) return { error: '工具未启用：qq_send_voice', status: 403 };
      return { key, agentCall };
    }

    const routes = createConsoleRouter();
    registerVideoGifRoutes(routes.on, {
      fs, path, crypto, env: process.env, cfg, ROOT, STATE_DIR,
      get currentMode() { return currentMode; },
      agentTokenOk, canonicalV2Key, validateFetchUrl, isXStatusLinkV2,
      downloadXDirectBuffer, isDouyinUrl, downloadDouyinVideo, douyinVideoOptions,
      downloadVideo, resolveCookiesFileFor, resolveAllowedVideoPath,
      gifOptionsFor, gifDeliveryPolicy, ensurePendingVideoLoaded,
      videoDelivery, videoDeliveryResult, videoSourceId, videoIdsForFile,
      videoToGif, gifFailureText, videoFileId, sendTrackedVideo, sendVideoPreviewToQQ, log,
    });
    registerVideoFramesRoutes(routes.on, {
      fs, path, env: process.env, cfg, STATE_DIR, VIDEO_DEFAULTS,
      validateFetchUrl, isXStatusLinkV2, downloadXDirectBuffer, xVideoNumber,
      resolveCookiesFileFor, isDouyinUrl, siteProfileKeyV2, findBrowser,
      browseBackendForV2, douyinPlayCache, downloadDouyinVideo, downloadVideo,
      biliPartNumber, fetchVideoViaDyx, videoToFrameGrid, log,
    });
    registerDownloadRoutes(routes.on, {
      cfg, sendToQQ, agentTokenOk, isLiveAgentToken, normalizeConvKeyInput, v2SessionAllowed,
      spawn, fs, path, os, logger: log,
    });
    registerGalleryRoutes(routes.on, {
      fs, path, env: process.env, stateDir: STATE_DIR, cfg,
      get currentMode() { return currentMode; },
      agentTokenOk, validateFetchUrl, isXStatusLinkV2, xStatusIdOfV2, xVideoNumber, xVideoType,
      getXMediaViaFx: xProbeMedia, getXVideoViaFx: xProbeVideo, pickVideoUrlByHead, xTweetMediaEgo: xTweetMediaSafe, fetchGallery, downloadGalleryUrls,
      downloadWithYtDlp, biliPythonPath, resolveCookiesFileFor, canonicalV2Key, videoDelivery,
      sendVideoToQQ, sendAlbumImage, looksLikeVideoBuffer, log,
    });
    const configStore = {
      read: () => readConfigObject(CONFIG_JSON_FILE),
      snapshot: () => readConfigSnapshot(CONFIG_JSON_FILE),
      write: file => atomicWriteJson(CONFIG_JSON_FILE, file),
      backup: () => backupLocalFile(CONFIG_JSON_FILE)
    };
    const authorizeGroup = createGroupAccess({ agentTokenOk, v2SessionAllowed, v2ToolEnabled });
    registerGroupStateRoutes(routes.on, {
      authorizeGroup, groupState, persistConfigSettings, atomicWriteJson, SOCIAL_V2_FILE, log, socialV2,
      retireSessionOne, slotKeyForScope, cfg, getSocialV2State, computeWakeSafetyV2, unreadCountV2,
      saveSocialV2State, clearGroupSessions,
      get stateWritable() { return stateWritable; },
      get state() { return state; },
    });
    registerGroupPromptRoutes(routes.on, {
      authorizeGroup, getSocialV2State, cfg, syncStickerLibrary, readRoleState, normalizeSocialToolFlags,
      voiceCfg, stickerEnabled, selfIdentityTextV2, roleForPromptScope, groupReplyStyleV2, replyTimingV2,
      unreadCountV2, computeWakeSafetyV2, slotScopeOfToken, formatMemoryV2, formatParticipationV2,
      confirmedSlangListV2, buildSlangContext, buildStickerContext, buildStickerStrategyHint,
      stickerPromptHint, voiceLibrary, initialPrompts, initialPromptMaxChars, canonicalV2Key,
      setInitialPrompt, log,
      get selfDisplayName() { return selfDisplayName; },
      get selfUserId() { return selfUserId; },
      get currentMode() { return currentMode; },
      get slangEntries() { return slangEntries; },
      get stickerEntries() { return stickerEntries; },
      get initialPromptsWritable() { return initialPromptsWritable; },
    });
    registerGroupHistoryRoutes(routes.on, {
      authorizeGroup, getSocialV2State, unreadMessagesV2, noteModelMessagesV2, readThroughSeqV2,
      requestedReadThroughSeqV2, ownerSleepCommandV2, log, wakeReasonBase, isAgentCall, isSleepingConfigV2,
      preSleepWaitBlockedV2, preSleepObservationMs, saveSocialV2State, acknowledgeMessagesV2,
      ensureWakeableV2, markReadCalledKeys, canonicalV2Key, unreadCountV2, computeWakeSafetyV2,
      normalizeConvKeyInput, resolveReplyInfo,
    });
    registerGroupWakeRoutes(routes.on, {
      authorizeGroup, v2ToolEnabled, getSocialV2State, requestedReadThroughSeqV2, WAKE_TRIGGER_KEYS,
      pickWakeTriggersV2, cfg, normalizeSpeakerIdsV2, sameWakeConfigV2, isAgentCall, isSleepingConfigV2,
      preSleepWaitBlockedV2, ownerSleepCommandV2, wakeReasonBase, log, appendActivity, unreadCountV2,
      readThroughSeqV2, preSleepObservationMs, saveSocialV2State, acknowledgeMessagesV2,
      persistConfigSettings, wakeConfigUpdatedKeys, canonicalV2Key, wakeConfigMissCount, cancelPendingWakeV2,
      cancelReplyCheckV2, setupSleepTimerV2, computeWakeSafetyV2, wakeReasonSeq, findV2MessageBySeq,
      scopeOwnerFor, normalizeConvKeyInput, modeAllowed, sendWakePromptV2,
      get currentMode() { return currentMode; },
    });
    registerGroupWaitRoutes(routes.on, {
      authorizeGroup, agentTokenOk, v2SessionAllowed, v2ToolEnabled, socialV2, getSocialV2State,
      readThroughSeqV2, unreadCountV2, cfg, canonicalV2Key, GROUP_REPLY_WAIT_MAX_MS, isAgentCall,
      pendingWaits, ACTIVE_WAIT_LEASE_MS, activeWaits, log, waitQuietV2, GROUP_WAIT_BATCH_MS,
      cancelPendingWakeV2, cancelReplyCheckV2, unreadMessagesV2, sleep, preSleepObservationMs,
      saveSocialV2State, preSleepWaitBlockedV2, noteModelMessagesV2, looksLikeUnfinished, GROUP_REPLY_TONE_V2,
      get currentMode() { return currentMode; },
    });
    registerGroupForwardRoutes(routes.on, {
      authorizeGroup, normalizeConvKeyInput, agentTokenOk, modeAllowed, cfg, v2ToolEnabled, getSocialV2State,
      seenForwardIds, bot, formatForwardResponse, log, rememberForwardMedia, MAX_MEDIA_COUNT,
      forwardMediaRefs, canonicalV2Key, forwardMediaKey, fetchMediaData,
      get currentMode() { return currentMode; },
    });
    registerGroupMembersRoutes(routes.on, {
      authorizeGroup, agentTokenOk, v2SessionAllowed, v2ToolEnabled, peekSocialV2State, agentMemberView,
      isAgentCall, canonicalV2Key, cfg, allowed, bot, onebotHttpAction, truncateText, log, socialV2,
      isLiveAgentToken, visibleMemberAliases, readMemberAliases, importMemberAliases, saveMemberAliases,
      sanitizeAliasText, allowAliasWrite, upsertMemberAlias,
      get currentMode() { return currentMode; },
    });
    registerVoiceProfileRoutes(routes.on, {
      authorizeVoiceProfile: (req, searchParams, bodyKey) => voiceProfileGuard(req, bodyKey, searchParams),
      ROOT, ttsCfg, listProfiles, switchPatch,
      applyVoicePatch(patch) {
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.socialV2 = file.socialV2 ?? {};
        file.socialV2.voice = file.socialV2.voice ?? {};
        file.socialV2.voice.tts = { ...(file.socialV2.voice.tts ?? {}), ...patch };
        atomicWriteJson(configFile, file);
        cfg.socialV2.voice.tts = { ...(cfg.socialV2.voice.tts ?? {}), ...patch };
        return cfg.socialV2.voice.tts;
      },
      log, getStyle, listStyles, learnAndInstall, validateFetchUrl,
    });
    registerAvatarRoutes(routes.on, { fetch, AbortSignal });
    const { deliverText, reserveSendQuota, isPrivateSendExemptV2 } = createTextDelivery({
      cfg, getSocialV2State, saveSocialV2State, sendMessagesV2, recordSentMessagesV2,
      resolveReplyAudienceV2, scheduleReplyCheckV2, log
    });
    registerGroupStickerRoutes(routes.on, {
      agentTokenOk, v2SessionAllowed, v2ToolEnabled, stickerEnabled, unifiedAgentToken,
      v2SessionInterjectionError, normalizeConvKeyInput, modeAllowed, shouldBlockSilentReply,
      mediaBlocked, getSocialV2State, resolveReplyTargetV2, resolveReplyAudienceV2, reserveSendQuota,
      sendStickerV2, collectStickerV2, getStickerImageData, syncStickerLibrary,
      formatStickerList, applyStickerNoteV2, setStickerRemarkV2, stickerForScope,
      safeFetchBuffer, MAX_MEDIA_BYTES, MEDIA_FETCH_ALLOW_PORTS, getImageDimensions, MAX_MEDIA_PIXELS,
      mimeFromBuffer, mimeFromUrl, toModelMedia, emotionReplay, truncateText,
      saveSocialV2State, scheduleReplyCheckV2, reportUnconfirmedSend, isPrivateSendExemptV2, log, appendActivity, cfg,
      get currentMode() { return currentMode; },
      get stickerEntries() { return stickerEntries; },
      get stickerSyncedAt() { return stickerSyncedAt; },
      get lastForcedAgentStickerSync() { return lastForcedAgentStickerSync; },
      set lastForcedAgentStickerSync(value) { lastForcedAgentStickerSync = value; },
    });
    registerGroupSendRoutes(routes.on, {
      authorizeGroup, v2SessionInterjectionError, modeAllowed, normalizeConvKeyInput, shouldBlockSilentReply,
      SENSITIVE_RE, hasKnownTokenFragment, getSocialV2State, reserveSendQuota,
      deliverText, saveSocialV2State, log, appendActivity, resolveReplyTargetV2,
      recentOutboundMessageIds, recallOneBotMessage,
      outboundMessageLedger, captureSendGuard, assertGroupMember, socialV2, bot, cfg,
      get currentMode() { return currentMode; },
    });
    registerModeRoutes(routes.on, {
      normalizeModeInput, VALID_MODES, readJsonSafe, path, STATE_DIR, atomicWriteJson, unwrap, api, log,
      cleanupSocialForModeChange, clearAllSocialV2Timers, drainAllPromptQueues, reconcileSessionPolicies,
      socialV2, setupSleepTimerV2, scheduleProactiveCheckV2,
      get currentMode() { return currentMode; },
      setPreset(value) { closedAgentPreset = value; },
      setMode(value) {
        currentMode = lastMode = value;
        syncHotTrendTimer();
      },
    });
    registerAccessRoutes(routes.on, {syncOwnerRelation,
      cfg, configStore, normalizeOwnerQQ, reconcileSessionPolicies, log,
    });
    registerModelsRoutes(routes.on, {
      cfg, configStore, REASONING_EFFORT_OPTIONS, withTimeout, fetchModelCatalog, unwrap, log,
      REASONING_EFFORT_DEFAULT, normalizeReasoningEffort,
      invalidateModelSelection() { modelSelectionEpoch += 1; },
    });
    registerSecurityRoutes(routes.on, {
      cfg, configStore, STATE_DIR, manualDirCommand, path, log, atomicWriteText,
      get stateDirHardened() { return stateDirHardened; },
      reharden() { stateDirHardened = null; hardenStateDirAcl(); },
      activateToken(value) { consoleToken = value; desktopLogin = null; },
    });
    routes.on('POST', '/api/console/desktop-login', ({ req, sendJson }) => {
      if (req.headers.origin !== undefined || req.headers['x-console-token'] !== consoleToken
          || req.headers['x-agent-call'] !== undefined || req.headers['x-agent-token'] !== undefined) {
        return sendJson({ ok: false }, 403);
      }
      const code = crypto.randomBytes(32).toString('hex');
      desktopLogin = { code, expires: Date.now() + 30000 };
      sendJson({ code });
    });
    registerSocialRoutes(routes.on, {
      enterActive, log, leaveActive, social, cfg, configStore, flushSummaries,
    });
    registerConfigRoutes(routes.on, {
      CONFIG_DOCS, configStore, cfg, isDeepStrictEqual, loadConfig, refreshAllDefaultWakeConfigsV2,
      reconcileSessionPolicies, socialV2, configuredDshBaseUrl,
      setSocialPaused(paused) {
        socialV2.paused = paused;
        if (paused) clearAllSocialV2Timers();
        else {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
        }
        saveSocialV2State();
        log('控制台全部设置：二代 AI 已' + (paused ? '暂停' : '恢复'));
      },
      log,
      updateRoleLimit(value) { roleInjectMaxChars = applyRoleInjectLimit(value); },
    });
    registerSimulationRoutes(routes.on, {
      cfg, configStore, deepMergeDefaults, SOCIAL_TOOL_DEFAULTS, normalizeSocialToolFlags, socialV2,
      refreshAllDefaultWakeConfigsV2, log, persistConfigSettings, clearAllSocialV2Timers,
      setupSleepTimerV2, scheduleProactiveCheckV2, saveSocialV2State,
    });
    registerStatusRoutes(routes.on, {
      fs, path, ROOT, netStatusSnapshot, readRoleState, bootSnapshot, socialV2, cfg,
      snowlumaHealthSnapshot, readActivityTail, isAgentCall, canonicalV2Key, agentTokenOk,
      isSessionAllowedInCurrentMode, runSelfcheck, unwrap, api,
      get currentMode() { return currentMode; },
      get dshReady() { return dshReady; },
      get closedAgentPreset() { return closedAgentPreset; },
      get hookWatchdogRef() { return hookWatchdogRef; },
      get lastTtsDegrade() { return lastTtsDegrade; },
    });
    registerRolesRoutes(routes.on, {
      readRoleState, sanitizeRoleName, fs, path, ROOT, writeRoleState, log, roleSummaries, ROLE_NAME_MAX,
      ROLE_CONTENT_MAX_BYTES, validateRoleName, roleFilePath, readRoleContent, roleWarnings,
      roleCharStats, roleSectionReport, applyRoleInjectLimit, readConfigObject, atomicWriteJson, cfg,
      validateRoleContent, writeRoleContent,
      get roleInjectMaxChars() { return roleInjectMaxChars; },
      set roleInjectMaxChars(value) { roleInjectMaxChars = value; },
    });
    registerPresetsRoutes(routes.on, {
      knownPresetName, PRESET_NAMES, readPresetPromptText, presetPromptWarnings, presetStatus,
      syncInstalledPreset, renderPresetPromptYaml, backupPresetFile, atomicWriteText, presetSourceYaml,
      fs, log, installedPresetYaml, listPresetBackups, path, PRESET_BACKUP_DIR, extractPresetPrefix,
      presetPromptBlockers,
    });
    registerSlangRoutes(routes.on, {
      cfg, normalizeSlangScope, createSlangEntry, SLANG_STATUS, saveSlangStore, log, slangWindows,
      slangExtractionCooldowns, slangSubmitTimes, slangResearchingIds, queueSlangTask, runSlangExtraction,
      runSlangResearch, path, ROOT, readConfigObject, atomicWriteJson, invalidateSlangLearnerSession,
      agentTokenOk, v2SessionAllowed, v2ToolEnabled, confirmedSlangListV2, buildSlangContext,
      redactKnownTokensOnly, allowSlangSubmit, canonicalV2Key, publicSlangEntry, mergeEvidence,
      appendActivity,
      get slangEntries() { return slangEntries; },
      set slangEntries(value) { slangEntries = value; },
      get slangStoreWritable() { return slangStoreWritable; },
    });
    registerMemesRoutes(routes.on, {
      listMemeWiki, readMemeMiss, removeMemeWiki, log, addMemeWiki,
    });
    registerSessionsRoutes(routes.on, {
      readJsonSafe, path, STATE_DIR, GUEST_SLOT_SUFFIX, sessionTitleCache, lastActivityAtOf, collectors,
      deliveryCursors, cfg, baseKeyOfConv, pending,
      get state() { return state; },
      get dshReady() { return dshReady; },
    });
    registerOperationsRoutes(routes.on, {
      isAgentCall,
      get videoDelivery() { return videoDelivery; },
    });
    registerEmotionRoutes(routes.on, {
      emotionHealth:()=>({writable:emotionWritable,writeFailed:emotionWriteFailed,lastSavedAt:emotionSavedAt,
        bytes:fs.existsSync(EMOTION_FILE)?fs.statSync(EMOTION_FILE).size:0}),
      STATE_DIR, flushEmotionStore, persistConfigSettings, emotionCfgOf, cfg, emotionGroupKeys, snapshotOf, toneProfile, emotionReplay, canonicalV2Key,
      listRelationLedger, redactSensitiveText, v2SessionAllowed, setMoodState, saveEmotionStore, log,
      appendActivity,
      get emotionStore() { return emotionStore; },
    });
    registerStickersRoutes(routes.on, {
      cfg, syncStickerLibrary, formatStickerList, applyStickerNoteV2, setStickerRemarkV2,
      get stickerEntries() { return stickerEntries; },
      get stickerSyncedAt() { return stickerSyncedAt; },
      get stickerStoreWritable() { return stickerStoreWritable; },
    });
    registerFeedbackRoutes(routes.on, {
      readToolLog, fs, TOOL_LOG_FILE, log, readFeedbackEntries, atomicWriteJson, FEEDBACK_FILE,
      agentTokenOk, v2SessionAllowed, v2ToolEnabled, feedbackTimes, cfg, truncateText,
      appendFeedbackEntry, appendActivity,
    });
    registerMemoryRoutes(routes.on, {
      agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State, memoryScopeFor, appendMemoryV2,
      saveSocialV2State, formatMemoryV2, redactKnownTokensOnly, groupMemoryPolicy, peekSocialV2State,
      memoryBucketSnapshot, formatMemoryBucketV2, memoryBucketOf,
    });
    registerLorasRoutes(routes.on, {
      cfg, fs, path, STATE_DIR, log,
    });
    registerTokensRoutes(routes.on, {
      tokenLedger, priceTable, log,
    });
    registerMessagingRoutes(routes.on, {
      SENSITIVE_RE, allowed, cfg, modeAllowed, escapeCqText, redactKnownTokensOnly, messageTransport, bot,
      text, SEND_TIMEOUT_MS, captureSendGuard, deliveryError, log, reportUnconfirmedSend,
      normalizeConvKeyInput, readRoleState, roleForWake, getSocialV2State, slotTokenOf, ensureSession,
      social, deliverPrompt, appendActivity, unquoteJsonString, socialV2, agentTokenOk, isLiveAgentToken,
      v2SessionInterjectionError, v2ToolEnabled, shouldBlockSilentReply, resolveReplyTargetV2,
      deliverText, get currentMode() { return currentMode; },
      get state() { return state; }, get dshReady() { return dshReady; },
    });
    registerWebRoutes(routes.on, {
      normalizeConvKeyInput, agentTokenOk, modeAllowed, cfg, resolveCookiesFileFor, readPage,
      browseBackendForV2, path, STATE_DIR, log, validateFetchUrl, findBrowser, fs, defaultCookiesFileFor,
      siteProfileKeyV2, browseWithCookies, browseViaEgo, extractItems, itemsFromText, pairPlayUrls,
      douyinPlayCache
    });
    registerImageMessageRoutes(routes.on, {
      agentTokenOk, v2SessionAllowed, v2ToolEnabled, path, ROOT, fs, mimeFromBuffer, normalizeConvKeyInput,
      modeAllowed, cfg, findMessageMedia, findMessageMediaLive, fetchMediaData, messageWasRecalled, log,
      isAgentCall, socialV2, fetchOneBotImage, os,
      get currentMode() { return currentMode; },
    });
    registerMediaSaveRoutes(routes.on, {
      normalizeConvKeyInput, isAgentCall, agentTokenOk, validateFetchUrl, MEDIA_FETCH_ALLOW_PORTS, path,
      STATE_DIR, isDouyinUrl, douyinPostKind, ytdlpPlatform, extractBiliUrls, videoSourceId, fs,
      probeVideoMetaV2, BILI_LIMITS, xStatusId, xVideoNumber, canonicalV2Key, videoDelivery, videoFileId,
      ensurePendingVideoLoaded, log, videoDeliveryResult, downloadDouyinVideo, douyinVideoOptions,
      isXStatusLinkV2, downloadXDirectBuffer, process, cfg, ROOT, downloadBiliVideo, biliPythonPath,
      downloadWithYtDlp, biliPartNumber, fetchVideoViaEgo, probeVideoAudio, videoPlatformName,
      safeFetchBuffer, looksLikeImageBuffer, setTimeout, fetch, clearTimeout,
      get currentMode() { return currentMode; },
    });
    registerFileSendRoutes(routes.on, {
      videoSourceId, normalizeConvKeyInput, agentTokenOk, v2SessionInterjectionError, isAgentCall,
      v2ToolEnabled, modeAllowed, cfg, safeFetchBuffer, MEDIA_FETCH_ALLOW_PORTS, sendImageToQQ,
      recordMediaSafe, imageReceiptStatus, log, path, os, STATE_DIR, fs, readHeadBytes,
      looksLikeVideoBuffer, ftypImageBrand, pendingVideoDeliveryForFile, videoDeliveryResult,
      sendVideoToQQ, videoDelivery, canonicalV2Key, ensurePendingVideoLoaded, sendTrackedVideo,
      sendVideoPreviewToQQ, imageQualityGate, mediaBlocked, resolveReplyAudienceV2, get currentMode() { return currentMode; },
    });
    registerSessionActionRoutes(routes.on, {
      baseKeyOfConv, convScopeOf, slotKeyForScope, slotTitleOf, sessionTitleCache, withTimeout, api,
      DSH_CONTROL_TIMEOUT_MS, saveState, log, anySessionIdFor, resetConversation, groupState,
      resetChatWorkspace,
      get state() { return state; },
    });
    registerRestartRoutes(routes.on, {
      bootSnapshot, guardAlreadyRunning, restartTaskRegistered, armRestartTask, setTimeout, log,
      restartBridge: lifecycle.restart, path, ROOT, fs, readJsonBoundedFile, RESTART_LAUNCH_FILE, process,
    });
    registerVoiceActionRoutes(routes.on, {
      voiceCfg, v2SessionInterjectionError, parseTargetKey, modeAllowed, cfg, resolveVoicePathForOperator,
      resolveAudioProcessing, inspectAudio, describeAudio, voiceBudgetCheck, sendVoiceV2, log, path,
      appendActivity, verifyVoiceMessageSent, fetch, reportUnconfirmedSend, VoiceRateLimitError,
      agentTokenOk, v2ToolEnabled, v2SessionAllowed, shouldBlockSilentReply, normalizeConvKeyInput,
      mediaBlocked, resolveReplyAudienceV2, synthesizeVoiceForV2, resolveVoicePathForV2, sendVoiceForV2, emotionReplay,
      listAudioFiles, canonicalV2Key, unifiedAgentToken, socialV2, onebotHttpAction, validateFetchUrl,
      MEDIA_FETCH_ALLOW_PORTS, voiceListenLimits, listenRecord, ROOT, renderVoiceLine, searchIndex,
      getTracks, learnStyle, listStyles, fs, voiceOutbox, singOutbox, voiceProfileGuard, voiceTaskIdentity,
      singSong, songReviewWarning, deliverSongV2, songTaskAllowed, AbortSignal,
      get currentMode() { return currentMode; },
      get voiceListenActive() { return voiceListenActive; },
      set voiceListenActive(count) { voiceListenActive = count; },
    });
    registerVideoClipRoutes(routes.on, {
      isAgentCall, unifiedAgentToken, agentTokenOk, v2SessionAllowed, v2SessionInterjectionError, v2ToolEnabled,
      get handleVideoClipRequest() { return handleVideoClipRequest; },
      get socialV2() { return socialV2; },
      get cfg() { return cfg; },
    });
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
      // `/api/avatar` 单独放行：浏览器 <img> 发不了自定义请求头，而控制台令牌只放在头/localStorage 里。
      // 这条路由只读、只接受 5-12 位纯数字 QQ、只打 qlogo 一个域名，不构成开放代理。
      const isAvatarProxy = url.pathname === '/api/avatar';
      // 兑换仅限同源登录页。登录码不接受为通用 API 令牌，且在返回前同步销毁。
      if (req.method === 'POST' && url.pathname === '/api/console/desktop-login/redeem') {
        const origin = 'http://127.0.0.1:' + boundPort;
        if (hostHeader !== '127.0.0.1:' + boundPort || req.headers.origin !== origin
            || req.headers['content-type'] !== 'application/json'
            || req.headers['x-agent-call'] !== undefined || req.headers['x-agent-token'] !== undefined) {
          return sendJson({ ok: false }, 403);
        }
        const ticket = desktopLogin;
        if (!ticket || Date.now() >= ticket.expires || req.headers['x-console-login'] !== ticket.code) {
          return sendJson({ ok: false }, 401);
        }
        desktopLogin = null;
        return sendJson({ token: consoleToken });
      }
      if (consoleToken && !tokenMatches && !isAvatarProxy) {
        if (req.method === 'GET' && url.pathname === '/') {
          const login = fs.readFileSync(path.join(ROOT, 'public', 'console-login.html'), 'utf8');
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end(login);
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
            // 2026-10-31 同批修复：ASMR 学语气 + 语音转文字也是她自己的只读面，
            // 没带令牌（模型常忘传）时不该被一起打死。
            '/api/asmr/',
            // /api/voice/listen 需要会话令牌并核验消息归属，不能作为免令牌代理开放。
          ];
          const tokenlessAgentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            || agentOpenPaths.some((p) => (p.endsWith('/') ? url.pathname.startsWith(p) : url.pathname === p));
          if (!tokenlessAgentAllowed) {
            const hint = url.pathname.startsWith('/api/socialV2/')
              ? '。只核对本次唤醒中同一会话的 key 和【会话令牌】。仅在发现抄错时更正一次，否则停止重试，等待下次唤醒。不要猜测或复述令牌。'
              : '';
            sendJson({ ok: false, error: '未授权：该接口的智能体调用必须携带有效的会话令牌' + hint }, 403);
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
        const closedAgentGroupMembers = currentMode === 'closed-agent' && url.pathname === '/api/socialV2/group-members';
        if (req.headers['x-agent-token'] === '') {
          sendJson({ ok: false, error: 'agent token 不能为空' }, 403);
          return;
        }
        // 暂停二代 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (!closedAgentMedia && socialV2.paused && isAgentCall(req) && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 二代模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (!closedAgentMedia && cfg.socialV2?.enabled === false && isAgentCall(req) && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 封闭模式的表情与群成员查询在各自的路由继续校验管理员会话令牌。
        if (isAgentCall(req) && url.pathname.startsWith('/api/socialV2/') && currentMode !== 'reserved2' && !closedAgentMedia && !closedAgentGroupMembers) {
          sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
          return;
        }
        // 管理端专用 v2 接口：带 agent token 的请求一律拒绝，防止 MCP 工具越权访问控制台功能
        // /api/socialV2/initial-prompt 也在这里：它是操作者写给 AI 的"环境背景"，
        // 让 AI 自己读/改等于把控制台的管理输入（以及未来可能写入的其它群信息）交给会话主体。
        // 2026-11-09 修复：retire-slot 是「跨会话破坏性」端点、resolve-scope 能跨会话读发送者/管理员身份，
        // 两者原来漏在这里，任意会话令牌都能调（管理员私聊已允许带令牌的其它端点不受影响）。
        const adminOnlyV2Paths = ['/api/operations/media-deliveries', '/api/operations/media-deliveries/clear', '/api/operations/video-deliveries', '/api/config/raw', '/api/socialV2/config', '/api/socialV2/activity', '/api/socialV2/reset', '/api/socialV2/states', '/api/socialV2/wake', '/api/socialV2/initial-prompt', '/api/socialV2/retire-slot', '/api/socialV2/resolve-scope', '/api/socialV2/emotion-v3', '/api/socialV2/emotion-replay', '/api/socialV2/moods', '/api/socialV2/relations', '/api/socialV2/mood', '/api/socialV2/relation'];
        // 【2026-11-18 修·P0】原来只认 x-agent-token：MCP 之外任何「带 x-agent-call 但不带令牌」的
        // 调用会整段跳过本闸门，直接落到后面的前缀白名单（那里恰好全是自查薄弱的端点）。
        if (isAgentCall(req) && (adminOnlyV2Paths.includes(url.pathname) || (url.pathname === '/api/socialV2/feedback' && req.method === 'GET') || (url.pathname === '/api/socialV2/tool-log' && req.method === 'GET'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // 表情库管理接口只允许控制台（带 agent token 的 v2 工具一律拒绝，防止越权改库）
        if (isAgentCall(req) && (url.pathname === '/api/stickers' || url.pathname.startsWith('/api/stickers/'))) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
        // 因此仅靠控制台令牌挡不住 AI。这里改成白名单：只有 AI 真正需要的面放行，
        // 其余（人格/提示词/思考强度/白名单/重启…）一律 403——避免以后新增管理端点时忘记拉黑。
        if (isAgentCall(req)) {
          const agentAllowed = url.pathname === '/api/status'
            || url.pathname.startsWith('/api/socialV2/')
            || url.pathname.startsWith('/api/send/')
            || url.pathname.startsWith('/api/images/')
            // 2026-10-29 修复：网页正文读取(qq_read_page) / 刷站(qq_browse) / 视频抽帧(qq_watch_video) 的前缀
            // 原来只写在"没带 agent token"的 agentOpenPaths 里，带了令牌反而落在白名单外 ——
            // 于是 qq_read_page 3/3、qq_watch_video 3/3 全部 403「该接口仅控制台可用」。
            || url.pathname.startsWith('/api/web/')
            || url.pathname.startsWith('/api/media/')
            // 图片出处查询与 X 搜索分别由各自路由处理。
            || url.pathname === '/api/image/lookup'
            || url.pathname === '/api/x/search'
            // LoRA 清单是只读的公开信息（文件名/底座/训练标签），AI 需要它才知道能画哪些角色
            || url.pathname === '/api/loras/list'
            // 模型下载（只允许写进 ComfyUI models/<类型>/，白名单在 download-routes.js 里校验）
            || url.pathname.startsWith('/api/download/')
            // ASMR 学语气（搜作品 / 列音轨 / 学模板 / 看模板）与语音转文字：全是她自己要用、
            // 且不涉及往任何会话发送的只读面。2026-10-31 修：原来漏在这里，MCP 带 agent token
            // 调进来一律 403「该接口仅控制台可用」，表现就是「ASMR 用不了」。
            || url.pathname.startsWith('/api/asmr/')
            || url.pathname === '/api/voice/listen'
            || url.pathname === '/api/authorize/read'
            // 自检是她自己的运维面：不带发信能力，也不跨会话读正文。
            // 漏在这张表里时的表现就是「该接口仅控制台可用」——工具在，一调就 403。
            || url.pathname === '/api/selfcheck'
            || url.pathname === '/api/media/save'
            || url.pathname === '/api/media/video-clip';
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
        if (await routes.dispatch({ req, res, url, readBody, sendJson, SECURITY_HEADERS, closedAgentGroupMembers, closedAgentMedia })) return;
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
      // 出站说明：本机走 TUN，程序一律直连（不自己拨代理），这行只是让日志能对上。
      log('出站：全直连（TUN 透明接管，程序不读系统代理）');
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
          // 顺手回收空壳 profile（2026-11-12 加）：
          // 刷一个关键词/看一个视频就新建一个 wb-profile-*，以前只清缓存、目录永不回收，
          // state 里会攒出一堆 cookie=0 的空壳。规则：超过 7 天没写过 cookie **且** 没有登录态才删。
          // cookie 名在 sqlite 里是明文（只有 encrypted_value 加密），读字节判断即可，不需要 sqlite。
          const LOGIN_MARKS = ['auth_token', 'ct0', 'twid', 'sessionid', 'sid_tt', 'passport_csrf_token',
            'SESSDATA', 'bili_jct', 'DedeUserID', 'web_session', 'BDUSS', 'PTOKEN', 'STOKEN', 'SUB', 'z_c0'];
          const profileCutoff = Date.now() - 7 * 86400 * 1000;
          for (const name of names) {
            if (!/^(wb-profile-|web-browse-profile)/.test(name)) continue;
            const root = path.join(STATE_DIR, name);
            try {
              const ck = path.join(root, 'Default', 'Network', 'Cookies');
              let stamp = 0;
              try { stamp = (await fs.promises.stat(ck)).mtimeMs; } catch { stamp = (await fs.promises.stat(root)).mtimeMs; }
              if (stamp >= profileCutoff) continue;
              let hasLogin = false;
              try {
                const text = (await fs.promises.readFile(ck)).toString('latin1');
                hasLogin = LOGIN_MARKS.some((mark) => text.includes(mark));
              } catch {}
              if (hasLogin) continue;
              await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 2 });
              log(`[profile] 回收空壳 profile ${name}`);
            } catch {}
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
  const conversationKey = key => canonicalV2Key(key) ?? baseKeyOfConv(String(key ?? ''));
  const messageSendQueue = createMessageSendQueue({ keyOf: conversationKey });
  // 发送回执按实际提交顺序记账，撤回与上下文、媒体来源去重分别维护。
  const outboundMessageLedger = createOutboundMessageLedger({ canonicalKey: conversationKey });
  const { qqHttpPaceGate, qqNoteRiskReply, varyIfRepeated, rememberSentText, clear: clearRecentSentTexts } =
    createMessageOutboundPolicy({ cfg, sleep, log, conversationKey });
  const messageTransport = createMessageTransport({
    fetchImpl: (...args) => fetch(...args),
    getHttpBaseUrl: () => cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000',
    getAccessToken: () => cfg.snowluma?.accessToken || '',
    sendQueue: messageSendQueue,
    ledger: outboundMessageLedger,
    paceHttp: qqHttpPaceGate,
    onApiError: qqNoteRiskReply
  });
  /** 最近出站的 id（新的在前）。limit 默认 10。 */
  function recentOutboundMessageIds(key, limit = 10) {
    return outboundMessageLedger.recent(key, limit);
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

  async function sendSdkText(key, part) {
    const [kind, id] = sendAddressOfKey(key);
    const outText = varyIfRepeated(key, part, { commit: false });
    const delivery = await messageTransport.sendSdk(bot, kind, id, text(escapeCqText(outText)), {
      timeoutMs: SEND_TIMEOUT_MS, label: 'QQ发送', info: { kind: 'text', preview: outText }
    });
    if (delivery.status !== 'sent') throw deliveryError(delivery);
    rememberSentText(key, outText);
    return { text: outText, messageId: delivery.messageId };
  }

  function noteSendError(key, result, error) {
    if (error.deliveryStatus === 'unconfirmed') {
      result.unconfirmed++;
      log('QQ 回执未确认，先核对会话消息', key);
      return;
    }
    result.failed++;
    try { qqNoteRiskReply(error?.message ?? error); } catch {}
    log('QQ 发送失败', key, error?.message ?? error);
  }

  function sendToQQ(key, msg, { ai = false } = {}) {
    const assertSendAllowed = captureSendGuard(key, { ai });
    return messageSendQueue.enqueue(key, async () => {
      const { text, refs } = parseStickerMarkers(redactKnownTokensOnly(msg));
      const parts = splitForQQ(text);
      const result = { sent: 0, failed: 0, unconfirmed: 0, texts: [], messageIds: [] };
      for (const [index, part] of parts.entries()) {
        try {
          assertSendAllowed();
          const sent = await sendSdkText(key, part);
          result.messageIds.push(sent.messageId);
          result.texts.push(sent.text);
          result.sent++;
        } catch (error) { noteSendError(key, result, error); }
        if (index < parts.length - 1 || refs.length) await sleep(cfg.sendDelayMs);
      }
      if (refs.length) {
        try {
          assertSendAllowed();
          const stickers = await sendStickerRefs(...sendAddressOfKey(key), refs.slice(0, 1));
          result.sent += stickers.length;
          if (!stickers.length) result.failed++;
        } catch (error) { noteSendError(key, result, error); }
      }
      return result;
    });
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
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    return messageSendQueue.enqueue(key, () => sendBurstToQQNow(key, messages, socialCfgOrMin, maybeMax, assertSendAllowed));
  }

  async function sendBurstToQQNow(key, messages, socialCfgOrMin, maybeMax, assertSendAllowed) {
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

    const result = { sent: [], failed: 0, unconfirmed: 0, total: messages.length };
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      const isLast = i === messages.length - 1;
      try {
        assertSendAllowed();
        const { text, refs } = parseStickerMarkers(msg);
        if (text) {
          await sendSdkText(key, text);
          result.sent.push(msg);
        }
        if (refs.length) {
          assertSendAllowed();
          const stickers = await sendStickerRefs(...sendAddressOfKey(key), refs.slice(0, 1));
          if (!text && stickers.length) result.sent.push(msg);
          if (!text && !stickers.length) result.failed++;
        } else if (!text) result.failed++;
      } catch (error) { noteSendError(key, result, error); }
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        await sleep(delay);
      }
    }
    return result;
  }

  // ── B站分享自动回传视频（2026-11-12 主人要求）──────────────────────────
  // 私聊群聊都自动、群里不用问直接发、≤10 分钟 且 ≤100MB。
  // SnowLuma 原生支持 video 段（MAX_VIDEO_SIZE=1536MB、走 highway 上传、自动缩略图），
  // 所以这里只需把下载好的本地文件当 video 段发出去。
  // 【2026-11-12 修·空白气泡真因】SnowLuma 上传视频时要用它自带的原生解码器
  // （ffmpegAddon.win32.x64.node）抽首帧当封面，本机这个 addon 加载不起来：
  //   WARN [Highway.Video] video thumbnail generation failed: Decoder not found
  // 视频本体照样传成功（orgfmt=t264、7.9MB、highway 2 秒），但**没有封面**，
  // QQ 气泡里就没有可显示的首帧 —— 看到的就是一个空白块。
  // 它的 video 段支持 data.thumb（fromSegment 会映射成 element.thumbUrl，
  // 加载器认本地文件路径），传了封面就不会再碰那个坏掉的解码器。
  const qqVideoPreparation = createQqVideoPreparation({
    getFfmpegPath: () => process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || path.join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe'),
    runProcess: runMediaProcess,
    makeThumbnail: makeVideoThumbV2,
    probeAudio: hasAudioStreamAsync,
    log,
  });
  const { probeVideoMeta: probeVideoMetaV2, probeVideoAudio, prepareVideoForQq } = qqVideoPreparation;

  let videoProbeOverride = null;
  /** Exact duration for clip validation, kept separate from QQ's integer duration metadata. */
  async function probeVideoMetaExactV2(videoPath) {
    if (typeof videoProbeOverride === 'function') return videoProbeOverride(videoPath);
    return qqVideoPreparation.probeClipMeta(videoPath);
  }

  /**
   * 视频封面。
   *
   * 【2026-11-12 修】这里原来写 ffmpegPath —— 它是别的函数里的**局部变量**，本作用域没有，
   * 运行时直接 ReferenceError（日志：封面异常：ffmpegPath is not defined），封面永远生成不了。
   * 【2026-12-07 修】17:07 那条不足 1 秒的媒体：固定 seek 1 秒取不到帧 + MJPEG 只吃
   * full-range YUV。取样/回退/像素格式统一交给 bili-video.makeVideoThumb（可离线单测）。
   */
  async function makeVideoThumbV2(videoPath) {
    try {
      const dir = path.join(STATE_DIR, 'bili');
      fs.mkdirSync(dir, { recursive: true });
      // 各群可以同时处理同名文件，封面由缓存清理任务按时间回收。
      const out = path.join(dir, crypto.randomUUID() + '.thumb.jpg');
      const got = await makeVideoThumb(videoPath, {
        out,
        width: 360,
        ffmpegPath: String(process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath
          || path.join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe')),
        runProcess: runMediaProcess,
        log: (line) => log(line)
      });
      if (!got) log('[bili] 封面生成失败：1 秒取样与首帧都没取到');
      return got || '';
    } catch (error) {
      log('[bili] 封面异常：' + (error?.message ?? error));
      return '';
    }
  }

  /** 时长 → 「6分32秒」/「1时05分20秒」。 */
  function formatBiliDurV2(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return h + '时' + String(m).padStart(2, '0') + '分' + String(r).padStart(2, '0') + '秒';
    if (m > 0) return m + '分' + String(r).padStart(2, '0') + '秒';
    return r + '秒';
  }

  /** 视频信息条：标题 + UP主 + 时长。 */
  function biliIntroTextV2(r) {
    const title = String(r?.title || '').trim() || '（无标题）';
    const up = String(r?.uploader || '').trim() || '未知';
    return '📺《' + title.slice(0, 100) + '》\nUP主：' + up.slice(0, 40) + '｜时长：' + formatBiliDurV2(r?.durationSec);
  }

  /**
   * 视频发出去之后，紧跟着补一条信息条（标题 / UP主 / 时长）。
   * 主人 2026-11-12 原话：「发送完视频的时候再补一条视频标题 up主 还有视频时长」。
   * 旧做法是把元数据塞进下一轮提示词、排一次唤醒让她自己说 —— 于是经常
   * 不说、说漏项、或者隔很久才开口。改成桥接自己发：确定、准确、时机对。
   * 想关掉：config.json 里 socialV2.biliVideo.introNote = false。
   */
  async function sendBiliIntroNoteV2(key, r) {
    if (cfg.socialV2?.biliVideo?.introNote === false) return;
    try {
      await sendToQQ(key, biliIntroTextV2(r), { ai: true });
      appendActivity(key + ' [bili] 已补信息条 ' + String(r?.title || '').slice(0, 30));
      log('[bili] ' + key + ' 已补信息条：《' + String(r?.title || '').slice(0, 30) + '》｜' + formatBiliDurV2(r?.durationSec));
    } catch (error) {
      log('[bili] 信息条发送失败：' + (error?.message ?? error));
    }
  }

  /** 记下「桥接刚自动转发过视频」，供下一轮唤醒提示词注入（她得知道自己发了什么）。 */
  function biliNoteIntroV2(key, r) {
    try {
      const st = getSocialV2State(key);
      if (!Array.isArray(st.pendingBiliIntros)) st.pendingBiliIntros = [];
      st.pendingBiliIntros.push({
        kind: String(r?.kind || 'video'),
        title: String(r?.title || '').slice(0, 100),
        uploader: String(r?.uploader || '').slice(0, 40),
        durationSec: Number(r?.durationSec || 0),
        at: Date.now()
      });
      if (st.pendingBiliIntros.length > 6) st.pendingBiliIntros = st.pendingBiliIntros.slice(-6);
      delete st.pendingBiliIntro;
      saveSocialV2State();
      log('[bili] 已记下上下文：《' + String(r?.title || '').slice(0, 30) + '》｜UP主：' + (r?.uploader || '未知') + '｜' + Number(r?.durationSec || 0) + '秒');
    } catch (error) {
      log('[bili] 记录上下文失败：' + (error?.message ?? error));
    }
  }

  /** 最近自动代发的视频（最多3条、6小时内），拼成一句话；没有就返回空串。 */
  function biliIntroListText(key) {
    try {
      const st = getSocialV2State(key);
      const list = Array.isArray(st.pendingBiliIntros) ? st.pendingBiliIntros : (st.pendingBiliIntro ? [st.pendingBiliIntro] : []);
      const fresh = list.filter((x) => x && Date.now() - Number(x.at || 0) < 6 * 3600 * 1000).slice(-3);
      if (!fresh.length) return '';
      return fresh.map((x) => (x.kind === 'album'
        ? (x.title || 'X 图集') + '（图集，作者 @' + (x.uploader || '未知') + '，不是视频）'
        : '《' + (x.title || '（无标题）') + '》｜UP主：' + (x.uploader || '未知') + '｜' + formatBiliDurV2(x.durationSec)
          + (x.kind === 'preview' ? '（已发替代预览）' : ''))).join('；');
    } catch { return ''; }
  }
  /** 代发记录已经喂给她了，清掉，免得下一轮重复播报。 */
  function clearBiliIntros(key) {
    try { const st = getSocialV2State(key); delete st.pendingBiliIntros; delete st.pendingBiliIntro; saveSocialV2State(); } catch {}
  }
  /** 把一段自定义文字 steer 进她正在跑的会话；成功返回 true。 */
  async function steerSessionTextV2(key, text, scope) {
    const slot = slotKeyForScope(baseKeyOfConv(key), scope);
    const sessionId = state.sessions[slot];
    if (!dshReady || !sessionId || !isCurrentSession(slot, sessionId) || !canReplyToQQ(replyOrigins.current(sessionId))) return false;
    const now = Date.now();
    if (steeringSlots.has(slot) || now - (lastSteerAt.get(slot) ?? 0) < STEER_MIN_INTERVAL_MS) return false;
    const requestId = crypto.randomUUID();
    steeringSlots.add(slot);
    try {
      replyOrigins.register(requestId, { sessionId, at: now });
      unwrap(await api.sessions.prompt({ sessionId, requestId, mode: 'steer', content: [{ type: 'text', text }] },
        AbortSignal.timeout(STEER_REQUEST_TIMEOUT_MS)), 'session.steer');
      if (!isCurrentSession(slot, sessionId)) { replyOrigins.reject(requestId); return false; }
      lastSteerAt.set(slot, now);
      return true;
    } catch (error) {
      replyOrigins.reject(requestId);
      throw error;
    } finally {
      steeringSlots.delete(slot);
    }
  }
  /** 代发视频后，当场插一句让她补解说；插不进去就留着等下次唤醒。 */
  async function nudgeVideoCommentaryV2(key) {
    // 【2026-11-29·B 档】默认不走「当场插话补解说」：那是一次真实的 sessions.prompt(steer)，
    // 等于让她为了一两句解说不必要地多跑一整轮模型。知情改由唤醒提示词注入承担（几乎零成本）。
    // 想恢复当场解说：config.json 里 socialV2.biliVideo.nudgeCommentary = true。
    if (cfg.socialV2?.biliVideo?.nudgeCommentary !== true) {
      log('[video] ' + key + ' 跳过当场插话（B 档），只留唤醒注入：' + String(biliIntroListText(key) || '').slice(0, 60));
      return;
    }
    try {
      const introText = biliIntroListText(key);
      if (!introText) return;
      const st = getSocialV2State(key);
      const scope = key.startsWith('private:') ? 'owner' : (scopeOwnerFor(key, st.lastWakeReason || '') ? 'owner' : 'guest');
      const text = '【桥接刚替你发了媒体】' + introText + '。\n'
        + '内容已经交付，接着聊就行。'
        + '请自然补一两句解说或感想：这视频讲什么、哪里有意思、你怎么看（一两句就够，别长篇）。';
      const ok = await steerSessionTextV2(key, text, scope);
      if (ok) { clearBiliIntros(key); log('[video] ' + key + ' 已插话让她补解说'); }
    } catch (error) { log('[video] 补解说插话失败：' + (error?.message ?? error)); }
  }

  const videoDeliveryFile = path.join(STATE_DIR, 'video-delivery.json');
  const videoDelivery = createVideoDeliveryTracker({ file: videoDeliveryFile, write: atomicWriteJson, log });

  const {
    downloads, videoSenderCheck, videoSenderCommit, savePendingVideoV2, noteClipIntent, hasClipIntent,
    autoVideoAllowed, ensurePendingVideoLoaded, notifyVideoGate, autoMediaAllowed, resumeVideoWorkV2,
    flushReadyVideosV2, flushBiliPendingV2, sendReadyVideo, getActiveVideo,
  } = createVideoOutbox({
    path, STATE_DIR, createVideoDownloadScheduler, videoDelivery,
    gifDeliveryPolicy: (...args) => gifDeliveryPolicy(...args), videoPlatformName, log, cfg,
    runBiliDownload: job => runBiliDownload(job), runDyxDownload: job => runDyxDownload(job), fs,
    canonicalV2Key, videoSourceId, readJsonSafe, videoDeliveryFile, sanitizeVideoUrl, extractBiliUrls,
    extractDyxUrls, restoreActiveVideoLinks, sendToQQ, captureSendGuard, SELF_GUARD, snowlumaHealth,
    sendVideoToQQ: (...args) => sendVideoToQQ(...args), appendActivity, biliNoteIntroV2,
    sendBiliIntroNoteV2, nudgeVideoCommentaryV2, VIDEO_DEDUPE_MS,
    get currentMode() { return currentMode; },
    get modeKnown() { return modeKnown; },
    get selfUserId() { return selfUserId; },
  });

  const {
    videoIdsForFile, rememberVideoFileSource, pendingVideoDeliveryForFile,
    prepareVideoDelivery, sendTrackedVideo, recordMediaSafe, gifDeliveryPolicy,
  } = createMediaDelivery({
    videoDelivery, canonicalV2Key, autoMediaAllowed, hasClipIntent, gifOptionsFor, log,
    assertCanSend: scope => captureSendGuard(scope, { ai: true })(),
    getActiveItem: getActiveVideo,
    savePending: savePendingVideoV2,
  });

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.snowluma.wsUrl,
    // WS 用 wsAccessToken（与 HTTP token 不同，见 snowluma-conn.js 头部注释）
    accessToken: cfg.snowluma.wsAccessToken || cfg.snowluma.accessToken || undefined,
    reconnect: true
  });

  const mediaHistory = {
    getVideoSelfId: () => selfUserId,
    readVideoHistory: async (group, started) => {
      const params = { group_id: Number(group), count: 20 };
      const recent = await onebotHttpAction('get_group_msg_history', params, { timeoutMs: 5000 });
      const rows = Array.isArray(recent.data) ? recent.data : recent.data?.messages;
      if (!Array.isArray(rows) || rows.length < 20 || rows.some(m => m?.time < Math.floor(started / 1000) - 3)) return rows;
      const { data } = await onebotHttpAction('get_group_msg_history', { group_id: Number(group), count: 100 }, { timeoutMs: 5000 });
      return Array.isArray(data) ? data : data?.messages;
    },
  };
  const { sendImageToQQ } = createImageSender({
    ...mediaHistory, recentOutboundMessageIds,
    cfg, fs, path, STATE_DIR, execFile, log, captureSendGuard, messageSendQueue,
    normalizeConvKeyInput, messageTransport, bot, SEND_TIMEOUT_MS, deliveryError,
  });

  const { sendVideoPreviewToQQ, sendVideoToQQ, uploadVideoToQQ } = createVideoSender({
    confirmedMessageId, sendImageToQQ, looksLikeUnknownSendError, ensurePendingVideoLoaded, canonicalV2Key,
    videoIdsForFile, gifOptionsFor, sendTrackedVideo, videoToGif, log, gifFailureText, videoFileId,
    videoDelivery, fs, gifDeliveryPolicy, prepareVideoDelivery, path, captureSendGuard, messageSendQueue,
    prepareVideoForQq, sendAddressOfKey, messageTransport, deliveryError, definitelyNotSubmitted, process,
    cfg, ROOT, STATE_DIR, runMediaProcess,
    ...mediaHistory,
  });

  const handleVideoClipRequest = createVideoClipHandler({
    root: ROOT, stateDir: STATE_DIR, fs, canonicalV2Key, ensurePendingVideoLoaded, videoDelivery,
    videoDeliveryResult, sanitizeVideoUrl, validateFetchUrl, resolveCookiesFileFor, biliPythonPath,
    ytdlpPlatform, downloadBiliVideo, downloadWithYtDlp, probeVideoMetaExactV2, probeVideoAudio,
    sendTrackedVideo, uploadVideoToQQ, log, videoSourceId, videoFileId,
    getFfmpegPath: () => process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath
      || path.join(ROOT, 'tools', 'ffmpeg', 'ffmpeg.exe'),
    videoClip: {
      VIDEO_CLIP_LIMITS, resolveVideoClipRange, clipVideo, videoClipVariantId, resolveAllowedVideoPath,
      safeVideoClipError, videoClipDownloadError,
    },
  });

  /** 转 GIF 的默认参数（config 可覆盖）；显式「发 GIF」和自动兜底共用这一份。 */
  function gifOptionsFor(extra = {}) {
    return {
      ffmpegPath: process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null,
      maxBytes: Number(cfg.socialV2?.biliVideo?.gifMaxBytes) || 6 * 1024 * 1024,
      maxSeconds: Number(cfg.socialV2?.biliVideo?.gifSeconds) || 8,
      fps: Number(cfg.socialV2?.biliVideo?.gifFps) || undefined,
      ...extra
    };
  }

  function biliPythonPath() {
    return String(process.env.SING_DEMUCS_PY || 'F:/tts/gsv/Scripts/python.exe');
  }

  function douyinVideoOptions(url, extra) {
    return {
      browser: findBrowser(),
      ego: browseBackendForV2(url, cfg) === 'ego',
      cache: douyinPlayCache,
      cookiesFile: defaultCookiesFileFor(url),
      profileDir: path.join(STATE_DIR, 'wb-profile-' + siteProfileKeyV2(url)),
      ...extra,
    };
  }

  /** 收到 B 站分享就后台下载并回传。不阻塞入站、也不影响唤醒。 */
  function maybeHandleBiliShareV2(key, text, segments, senderId, directives) {
    if (!autoMediaAllowed(key, 'bili')) return;
    const urls = directives.bili.filter(url => !directives.clips.has(url));
    dispatchVideoLinkBatch(urls, (url) => startBiliVideoJob(key, url, senderId, { asGif: directives.gifs.has(url) }));
  }

  function startBiliVideoJob(key, url, senderId, opts = {}) {
    ensurePendingVideoLoaded();
    return downloads.start(key, 'bili', url, senderId, opts.asGif === true);
  }

  // ── 多平台视频（dyxhsdownloader.com，主人 2026-11-12 指定）─────────────────
  // B 站仍走 yt-dlp（1080p + 有 UP 主）；这里补的是抖音/小红书/快手/微博/TikTok/IG/X/Reddit，
  // 这些站 yt-dlp 基本啃不动。链接识别在 bridge 侧做，解析交 dyx-video.js。
  const recentXImages = new Map();

  /** 从文本/消息段里抽多平台视频链接（B 站不在这里，走 yt-dlp 那条）。 */
  function logSanitizedVideoUrl(raw, url) {
    log('[video] URL 已净化 raw=' + String(raw).slice(0, 90) + ' clean=' + url.slice(0, 90));
  }

  function extractDyxUrls(text, segments) {
    return extractMultiPlatformVideoUrls(text, segments, sanitizeVideoUrl, logSanitizedVideoUrl);
  }

  // ── X（推特）媒体分流（2026-11-29 新增）────────────────────────────────────
  // 以前这里只认 media.videos：图集推文会被打成「没有视频」直接判失败，再拿 yt-dlp 和第三方站硬啃，
  // yt-dlp 回 No video could be found、站点回空，链接就死在那里。
  // 现在先用 fxtwitter 公开 API 探一次（一次 JSON、几百毫秒，不碰浏览器），按 kind 分流：
  // photos → 下载原图发群；video/mixed → 照旧走视频链路；none → 交给她自己接手。
  const X_STATUS_RE = /(?:^|\/\/|\.)(?:x|twitter)\.com\/[^/?#]+\/status\/\d{8,25}/i;
  const X_IMAGE_RE = /(?:https?:\/\/)?pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/[^\s"'<>]+/gi;

  /**
   * 从 X 链接里取状态号。
   * 生产用 x-video-fx 的解析；VM 夹具里那条 import 不会注入，所以给一条同义回退，
   * 别让「取 id」这一步把整条入站链路打挂（历史坑：xStatusId is not defined）。
   */
  function xStatusIdOfV2(url) {
    const raw = String(url || '');
    const viaFx = typeof xStatusId === 'function' ? xStatusId(raw) : '';
    return viaFx || (/\/status(?:es)?\/(\d{1,25})/.exec(raw) || [])[1] || '';
  }

  /** 这条链接是不是 X 推文页（status/数字）。 */
  function isXStatusLinkV2(url) {
    return X_STATUS_RE.test(String(url || '')) && !!xStatusIdOfV2(url);
  }

  /** 从文本/消息段里抽裸图片直链（pbs.twimg.com/media/...）。 */
  function extractXImageUrls(text, segments) {
    const bag = [videoMessageText(text, segments), ...videoSegmentTexts(segments)];
    const out = [];
    for (const b of bag) {
      for (const m of String(b).matchAll(X_IMAGE_RE)) {
        const u = sanitizeVideoUrl(m[0].trim(), { hosts: ['pbs.twimg.com'] });
        if (!u) continue;
        if (!out.includes(u)) out.push(u);
      }
    }
    return out.slice(0, 2);
  }

  /** pbs 小图 URL 升原图（name=orig）。 */
  function xPhotoOrigUrl(url) {
    let u = String(url || '').trim();
    if (!u) return '';
    if (!/pbs\.twimg\.com/i.test(u)) return u;
    if (/[?&]name=/i.test(u)) u = u.replace(/([?&])name=[^&]*/i, '$1name=orig');
    else u += (u.includes('?') ? '&' : '?') + 'name=orig';
    return u;
  }

  /**
   * X 视频选源：并行 HEAD 读体积，优先最高可确认不超限的档位。
   * HEAD 失败/无长度不当作超限：仍按最高分辨率先试，下载器按 maxBytes 校验并继续尝试其它候选；
   * 只有全部候选都确认超限时才试最低档。
   */
  async function pickVideoUrlByHead(video, maxBytes) {
    const list = (video && Array.isArray(video.variants) ? video.variants : [])
      .filter((v) => v && /^https?:\/\//i.test(String(v.url || '')));
    const candidates = [];
    const seen = new Set();
    for (const v of list.slice().sort((a, b) => Math.max(b.width || 0, b.height || 0) - Math.max(a.width || 0, a.height || 0))) {
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      candidates.push(v);
    }
    if (!candidates.length && video && /^https?:\/\//i.test(String(video.url || ''))) candidates.push({ url: video.url, width: video.width, height: video.height });
    if (!candidates.length) return '';
    // 单档没有选源收益，GET 下载器仍按实际字节数限流。
    if (candidates.length === 1) return candidates[0].url;
    const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 100 * 1024 * 1024;
    // HEAD 互相独立：并行探测，最坏只等一档超时（6s），不串行叠加。
    const checked = await Promise.all(candidates.map(async (v) => {
      try {
        const headUrl = new URL(v.url);
        if (headUrl.protocol !== 'https:' || headUrl.host !== 'video.twimg.com' || headUrl.username || headUrl.password) return { state: 'unknown' };
        const r = await fetch(headUrl, { method: 'HEAD', redirect: 'error', headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://x.com/' }, signal: AbortSignal.timeout(6000) });
        const len = Number(r.headers.get('content-length') || 0);
        if (r.ok && len > 0) return { state: len <= limit ? 'fit' : 'oversize', bytes: len };
        return { state: 'unknown' };
      } catch { return { state: 'unknown' }; }
    }));
    const fit = checked.findIndex((x) => x.state === 'fit');
    let index = fit >= 0 ? fit : checked.findIndex((x) => x.state === 'unknown');
    let reason = fit >= 0 ? '超限或无法确认的更高档已跳过' : '高档 HEAD 未确认体积，按分辨率优先尝试（下载阶段按上限校验）';
    if (index < 0) { index = candidates.length - 1; reason = '所有档位都超过上限，只能试最低档'; }
    const chosen = candidates[index];
    if (index !== 0) {
      const size = checked[index]?.bytes ? '（' + (checked[index].bytes / 1048576).toFixed(1) + 'MB）' : '';
      log('[dyx] 选源：' + reason + '，取 ' + (Math.max(chosen.width || 0, chosen.height || 0) || '?') + 'p' + size + '（候选 ' + candidates.length + ' 档）');
    } else if (checked[0]?.state === 'unknown') {
      log('[dyx] 选源：最高档 HEAD 未能确认体积，按最高分辨率尝试，下载阶段再按上限校验');
    }
    return chosen.url;
  }

  async function fetchXVideoBuffer(video, maxBytes) {
    const first = await pickVideoUrlByHead(video, maxBytes);
    const urls = [...new Set([first, video?.url, ...(video?.variants || []).map((item) => item.url)].filter(Boolean))];
    let error = 'X 没有返回可用的视频直链';
    // 优先试完备选档位。每项最多额外重试一次下载，不重试 QQ 提交。
    let retryUrl;
    const deadline = Date.now() + 20000;
    for (let i = 0; i <= urls.length; i++) {
      const retry = i === urls.length;
      const url = retry ? retryUrl : urls[i];
      if (!url) break;
      if (retry) {
        if (deadline - Date.now() < 1500) break;
        await new Promise(resolve => setTimeout(resolve, 350));
        if (Date.now() >= deadline) break;
        log('[dyx] X 直链网络中断，重试下载一次');
      }
      try {
        const fetched = await safeFetchRawBuffer(url, maxBytes, { allowPorts: MEDIA_FETCH_ALLOW_PORTS, referer: 'https://x.com/',
          timeoutMs: retry ? Math.max(1, Math.min(10000, deadline - Date.now())) : undefined });
        const buffer = fetched?.buffer ?? fetched;
        if (Buffer.isBuffer(buffer) && buffer.length <= maxBytes && looksLikeVideoBuffer(buffer)) {
          return { ok: true, buffer, bytes: buffer.length, sourceUrl: url,
            asGif: video?.type === 'gif' || /\/tweet_video\/[^/?]+\.mp4(?:\?|$)/i.test(url) };
        }
        error = 'X 直链没有返回可识别的视频';
      } catch (e) {
        error = String(e?.message || e);
        if (/ECONNRESET|EAI_AGAIN|socket hang up|socket disconnected before secure TLS connection was established/i.test(String(e?.code || '') + ' ' + error)) {
          retryUrl ??= url;
        }
      }
    }
    return { ok: false, error };
  }

  async function downloadXDirectBuffer(url, maxBytes) {
    try {
      const fx = await xProbeVideo(url, { timeoutMs: 12000, getxbotTimeoutMs: 12000 });
      if (!fx?.ok) return fx || { ok: false, error: 'X 没有返回视频' };
      const result = await fetchXVideoBuffer(fx.video || { url: fx.url }, maxBytes);
      // 即使直链读取失败，也保留 fx 已确认的 GIF 类型，供第三方兜底的短动图
      // 保存链路继续跳过普通视频的「太短/太小」门禁，并写入 x-gif 身份。
      return { ...result, title: fx.title, author: fx.author,
        asGif: result.asGif === true || fx.video?.type === 'gif' || /\/tweet_video\/[^/?]+\.mp4(?:\?|$)/i.test(String(fx.video?.url || fx.url || '')) };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  const {
    sendAlbumImage, sendXPhotosV2, sendXAlbumNoteV2, claimXAlbumContinueV2, runXAlbumContinuationV2,
  } = createAlbumDelivery({
    videoDelivery, recordMediaSafe, canonicalV2Key, sendImageToQQ, sendToQQ, log,
    acceptImageBuffer, xPhotoOrigUrl, getXMediaViaFx: xProbeMedia, downloads, notifyVideoGate,
    getConfig: () => cfg.socialV2?.biliVideo,
    fetchPhoto: url => safeFetchRawBuffer(url, MAX_MEDIA_BYTES, {
      allowPorts: MEDIA_FETCH_ALLOW_PORTS, referer: 'https://x.com/',
    }),
    statusIdFromLink: url => isXStatusLinkV2(url) ? xStatusIdOfV2(url) : '',
    onContinued(key, album, author) {
      const progress = album.albumSent + '/' + album.total;
      appendActivity(key + ' [dyx] X 图集续发 ' + album.sent + ' 张，累计 ' + progress);
      biliNoteIntroV2(key, { kind: 'album', title: 'X 图集续发 ' + progress + ' 张', uploader: author || '', durationSec: 0 });
    },
  });

  /** 裸 X 图片直链：下一张原图发群（不是视频，别走视频链路）。 */
  function startXImageJob(key, url, senderId) {
    const jobId = key + '|image|' + xPhotoOrigUrl(url);
    const now = Date.now();
    const cutoff = now - 10 * 60 * 1000;
    if (recentXImages.get(jobId) > cutoff) return false;
    const gate = videoSenderCheck(key, senderId, 'dyx');
    if (!gate.allowed) {
      log('[video] ' + key + ' 发送者 ' + String(senderId ?? '?') + ' 触发过频，跳过图片直链（' + gate.winMin + ' 分钟内上限 ' + gate.max + ' 次）');
      return false;
    }
    recentXImages.set(jobId, now);
    if (recentXImages.size > 200) {
      for (const [id, at] of recentXImages) if (at <= cutoff) recentXImages.delete(id);
    }
    videoSenderCommit(key, senderId, 'dyx');
    void (async () => {
      const u = xPhotoOrigUrl(url);
      let submitted = false;
      log('[video] ' + key + ' stage=parse result=start platform=X-图片 url=' + String(u).slice(0, 110));
      try {
        const fetched = await safeFetchRawBuffer(u, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS, referer: 'https://x.com/' });
        const buf = fetched && fetched.buffer ? fetched.buffer : fetched;
        if (!buf || buf.length < 1024) { log('[dyx] X 图片直链下载为空：' + String(u).slice(0, 90)); return; }
        if (!acceptImageBuffer(buf, 'X 图片')) { log('[dyx] X 图片直链没过图片校验：' + String(u).slice(0, 90)); return; }
        if (!autoMediaAllowed(key, 'dyx')) return;
        submitted = true;
        const confirmed = confirmedMessageId(await sendImageToQQ(key, buf, { gallery: true })) !== null;
        recordMediaSafe({ scope: key, status: confirmed ? 'sent' : 'unconfirmed', mediaType: 'gallery', note: confirmed ? '' : 'QQ 回执未确认' });
        appendActivity(key + ' [dyx] X 图片' + (confirmed ? '已发 1 张' : '回执未确认，先核对消息'));
      } catch (e) {
        if (submitted) {
          submitted = looksLikeUnknownSendError(e);
          recordMediaSafe({ scope: key, status: submitted ? 'unconfirmed' : 'failed', mediaType: 'gallery', note: submitted ? 'QQ 回执未确认' : '发送失败' });
        }
        log('[dyx] X 图片直链异常：' + String(e?.message ?? e).slice(0, 130));
      } finally {
        if (!submitted) recentXImages.delete(jobId);
      }
    })();
    return true;
  }

  /**
   * 桥接弄不下来的分享链接：记一条待办 + 尽量当场交给她本人处理。
   * 主人 2026-11-29 要求：失败别由桥接自己硬回一句「弄不下来」当终点，
   * 她醒着就当场插话交过去；她没在跑就记进 state，等下次唤醒注入提示词。
   */
  async function handoffMediaToAgentV2(key, url, platform, why) {
    const reason = String(why || '桥接这边解析不出可下载的媒体').slice(0, 120);
    downloads.forget(key, videoSourceId(url) || url);
    try {
      const st = getSocialV2State(key);
      if (!Array.isArray(st.pendingMediaHandoffs)) st.pendingMediaHandoffs = [];
      st.pendingMediaHandoffs.push({ url: String(url).slice(0, 300), platform: String(platform || ''), why: reason, at: Date.now() });
      if (st.pendingMediaHandoffs.length > 3) st.pendingMediaHandoffs = st.pendingMediaHandoffs.slice(-3);
      saveSocialV2State();
    } catch {}
    const st2 = getSocialV2State(key);
    const scope = key.startsWith('private:') ? 'owner' : (scopeOwnerFor(key, st2.lastWakeReason || '') ? 'owner' : 'guest');
    const isX = /(?:^|\/\/|\.)(?:x|twitter)\.com\//i.test(String(url || ''));
    const how = isX
      ? '推文图集用 qq_gallery_fetch(url=这条链接, count=4) 抓图直接发群，要单张原图用 qq_save_media_url，要确认到底有没有视频用 qq_watch_video 抽帧。'
      : '先 qq_save_media_url 试存，再 qq_gallery_fetch 抓；都不行就照实说拿不到。';
    const text = '【桥接没弄下来，交给你】' + (platform || '分享链接') + '：' + url + '\n原因：' + reason + '\n'
      + '这条 yt-dlp / 第三方站都啃不动，别让群友干等。你自己接手：' + how
      + '拿不到就直说拿不到，别编内容。';
    let steered = false;
    try { steered = await steerSessionTextV2(key, text, scope); } catch (e) { log('[video] 交接插话失败：' + (e?.message ?? e)); }
    if (steered) { log('[video] ' + key + ' 解析失败的链接已当场交给她'); return true; }
    notifyVideoGate(key, '这条 ' + (platform || '分享链接') + ' 我这边解析不出来，我记着了，等我自己上手看。');
    log('[video] ' + key + ' 交接没插进去（她没在跑），已记待办，下次唤醒会注入');
    return false;
  }

  /** 取出并清空「解析失败待办」，拼成一行注入唤醒提示词（2 小时内有效）。 */
  function takePendingMediaHandoffs(key) {
    try {
      const st = getSocialV2State(key);
      const list = Array.isArray(st.pendingMediaHandoffs) ? st.pendingMediaHandoffs : [];
      const fresh = list.filter((x) => x && Date.now() - Number(x.at || 0) < 2 * 3600 * 1000).slice(-3);
      delete st.pendingMediaHandoffs;
      saveSocialV2State();
      if (!fresh.length) return '';
      return fresh.map((x) => (x.platform || '分享链接') + '：' + x.url + '（' + (x.why || '解析失败') + '）').join('；')
        + '。请你自己接手：X 图集用 qq_gallery_fetch(url=链接, count=4) 抓图发群，单张原图用 qq_save_media_url，确认有没有视频用 qq_watch_video；拿不到就照实说。';
    } catch { return ''; }
  }

  /** 收到多平台分享就后台解析、下载并回传。不阻塞入站、也不影响唤醒。 */
  function maybeHandleDyxShareV2(key, text, segments, senderId, directives) {
    if (!autoMediaAllowed(key, 'dyx')) return;
    if (!directives.multi.length) {
      // 没有推文页/视频页链接时，再看有没有裸图片直链（pbs.twimg.com/media/...）：
      // 这种链接以前完全进不来（DYX 正则只认推文页），消息就那么沉了。
      let imgs = [];
      try { imgs = extractXImageUrls(text, segments); } catch { imgs = []; }
      if (imgs.length) startXImageJob(key, imgs[0], senderId);
      return;
    }
    const urls = directives.multi.filter(url => !directives.clips.has(url));
    dispatchVideoLinkBatch(urls, (url) => startDyxVideoJob(key, url, senderId, { asGif: directives.gifs.has(url) }));
  }

  /** 平台名（失败提示里要写清是哪家的锅，别只回一句「弄不下来」）。 */
  function videoPlatformName(url) {
    const u = String(url || '').toLowerCase();
    if (/douyin|iesdouyin/.test(u)) return '抖音';
    if (/xiaohongshu|xhslink/.test(u)) return '小红书';
    if (/kuaishou/.test(u)) return '快手';
    if (/weibo|t\.cn/.test(u)) return '微博';
    if (/tiktok/.test(u)) return 'TikTok';
    if (/instagram/.test(u)) return 'Instagram';
    if (/x\.com|twitter/.test(u)) return 'X';
    if (/reddit/.test(u)) return 'Reddit';
    if (ytdlpPlatform(url) === 'bilibili') return 'B站';
    return '这个平台';
  }

  function startDyxVideoJob(key, url, senderId, opts = {}) {
    ensurePendingVideoLoaded();
    return downloads.start(key, 'dyx', url, senderId, opts.asGif === true);
  }

  /** 语音文件必须是绝对路径再交给 OneBot：相对路径会被对端按它自己的 CWD 解析，结果是空语音条。 */
  function absoluteVoicePath(filePath) {
    const raw = String(filePath || '');
    const candidates = [
      raw,
      path.resolve(ROOT, raw),
      path.resolve(ROOT, 'audio', raw)
    ];
    for (const c of candidates) {
      try { if (fs.statSync(c).isFile()) return c; } catch {}
    }
    return path.resolve(ROOT, raw);
  }
  function sendVoiceDirectV2(key, filePath, leadingSegments = [], beforePosting) {
    const assertAllowed = captureSendGuard(key, { ai: true });
    return messageSendQueue.enqueue(key, () => sendVoiceDirectV2Now(key, filePath, leadingSegments, beforePosting, assertAllowed));
  }

  async function sendVoiceDirectV2Now(key, filePath, leadingSegments, beforePosting, assertAllowed) {
    const voice = voiceCfg();
    assertAllowed();
    const finishBudget = voiceBudgetCheck(key, voice);
    try {
      const probe = await inspectAudio(filePath, { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, ffmpegPath: voice.ffmpegPath });
      if (!probe.ok) throw new Error(probe.error || '音频不合规');
      assertAllowed();
      const [kind, id] = sendAddressOfKey(key);
      // 【2026-12-08 修：语音条没声音】原来这里直接把相对路径（audio/tts/x.wav）塞进 record 段，
      // OneBot 进程按**它自己的**工作目录解析，找不到文件 → 发出一条空语音气泡（本地 inspectAudio
      // 却通过了，因为桥接自己的 CWD 是对的）。老路径 sendVoiceV2 过 processAudioVolume 会拿到绝对
      // 路径，所以只有这条新加的直发路径漏了。统一转绝对，并对两种可能的根做兜底探测。
      const absFile = absoluteVoicePath(filePath);
      const message = [...leadingSegments, { type: 'record', data: { file: absFile } }];
      let sent;
      try {
        sent = await onebotPostMessage(kind, id, message, 60000, () => {
          assertAllowed();
          beforePosting?.();
        });
      } catch (error) {
        if (!looksLikeUnknownSendError(error)) throw error;
      }
      if (confirmedMessageId(sent) === null) {
        log('[voice] ' + key + ' 标记语音回执未确认，请先核对会话消息');
        return { sendStatus: 'unconfirmed' };
      }
      finishBudget(true);
      log('[voice] ' + key + ' 已发送标记语音 ' + absFile);
      return sent;
    } finally {
      finishBudget();
    }
  }

  // ── 语音出站队列（2026-12-08）────────────────────────────────────────────
  // 改造前：[voice:] 的合成 + 三道自检 + 发送全部 sync 串在 onebotSend 里 —— 正文已经送达，
  // 调用方却要等语音条发完才返回；冷启动 35 秒 + 三个 python 自检能拖到一分钟。
  // 现在正文立即返回，语音条在这里串行补发（并发 1，防止 8G 卡上几条语音互踩显存）。
  // 队列骨架在 src/voice-outbox.js（有单测），这里只注入真实动作。
  // 持久化：state/voice-outbox.json（原子替换 + 有界读）。
  // 队列在「排队 / 合成中 / 发送中」三个阶段都落盘，重启后只补发还没发出去的；
  // sending 说明已经进了 OneBot 调用，回执未知 —— 去重，绝不重发。
  const voiceOutboxStore = createVoiceOutboxStore({ file: path.join(STATE_DIR, 'voice-outbox.json'), fs, log });
  let pendingVoiceRecovery = voiceOutboxStore.read();
  const voiceOutbox = createVoiceOutbox({
    synthesize: (text, opts) => synthesizeVoiceForV2(text, opts),
    // 发送点守卫：就贴在 sendVoiceDirectV2（内部马上 onebotPostMessage）之前再复核一次。
    send: (key, filePath, job) => sendVoiceDirectV2(key, filePath, [], () => {
      if (!voiceJobStillAllowed(job)) throw new Error('会话或账号已变化，放弃发送这条语音');
    }),
    log,
    stat: voiceStatLine,
    onIdle: () => maybePrewarmPhrasesV2(),
    store: { write: (rows) => voiceOutboxStore.write([...pendingVoiceRecovery, ...rows]) },
    canResume: (job) => voiceJobStillAllowed(job),
    // 队列内再复核一次：合成完成后先看记录还在不在，再在这里确认账号/会话没变。
    beforeSend: (job) => voiceJobStillAllowed(job),
    makeId: () => 'v-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    after: (job, made) => { if (job.meta?.audience) emotionReplay.reply(job.key, job.meta.audience, 'voice', made.moodBias); }
  });
  function voiceStatLine(rec) {
    try {
      const file = path.join(ROOT, 'state', 'voice-stats.jsonl');
      fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n', 'utf8');
      try {
        const st = fs.statSync(file);
        if (st.size > 4 * 1024 * 1024) fs.renameSync(file, file + '.1');
      } catch {}
    } catch { /* 统计写不了绝不影响说话 */ }
  }
  function enqueueVoiceV2(key, items, meta = {}, identity = voiceTaskIdentity(key)) {
    return messageSendQueue.runDetached(() => voiceOutbox.enqueue(key, items, { ...meta, ...identity }));
  }
  function voiceTaskIdentity(key) {
    return {
      account: selfUserId || undefined,
      workspaceEpoch: workspaceEpochValue(),
      binding: sessionBindingOf(key),
      sessionId: state.sessions[key] ?? undefined
    };
  }
  // 工作区代际：落盘在 state.json（state.workspaceEpoch），清空工作区成功才 +1。
  // 与进程内 sessionEpoch 的区别：它跨重启连续，能证明「这是不是同一代工作区」；
  // sessionEpoch 每次启动从 0 数，只用于进程内防「在途 ensureSession 复活旧会话」。
  function workspaceEpochValue() {
    const n = Number(state.workspaceEpoch);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  /** 会话绑定：会话 id + 会话策略（模式/预设/owner 都在策略串里）。存进 state.json，跨重启稳定。 */
  function sessionBindingOf(key) {
    const sid = String(state.sessions[key] ?? '');
    const policy = String(state.sessionPolicies[key] ?? '');
    return sid + '|' + policy;
  }
  /**
   * 恢复前 / 发送前的授权复核：账号、工作区代际、会话绑定、当前模式四项都成立才允许发。
   * 这就是「工作区重置成功 / 会话重建后，旧任务不能跨代发」的落点；
   * 判定逻辑在顶层纯函数 voiceJobAuthorized 里，离线回归直接跑它。
   */
  function voiceJobStillAllowed(job) {
    try {
      if (mediaBlocked(job.key,job.source || job.mediaKind==='sing'?'sing':'voice',job.audience || job.meta?.audience)) return false;
      return voiceJobAuthorized(job, {
        account: selfUserId || null,
        workspaceEpoch: workspaceEpochValue(),
        binding: sessionBindingOf(job.key),
        allowSend: () => isSessionAllowedInCurrentMode(job.key)
      }).ok;
    } catch { return false; }
  }
  function restoreVoiceOutboxWhenReady() {
    if (!pendingVoiceRecovery.length || !snowlumaHealth.connected || !selfUserId || SELF_GUARD.mismatch) return;
    const rows = pendingVoiceRecovery;
    pendingVoiceRecovery = [];
    try {
      const result = voiceOutbox.restore(rows, {
        canResume: (job) => Boolean(job.sessionId) && job.account === selfUserId
          && isCurrentSession(job.key, job.sessionId) && voiceJobStillAllowed(job),
        account: selfUserId
      });
      log(`[voice] 重启恢复 ${result.total} 条：本批 ${result.resume}，待续 ${result.deferred}，去重 ${result.dedupe}，丢弃 ${result.dropped}，跳过 ${result.skipped}`);
    } catch (error) {
      log('[voice] 语音队列恢复失败（不影响后续新语音）：' + String(error?.message ?? error).slice(0, 140));
    }
  }
  function songTaskAllowed(job) {
    try {
      captureSendGuard(job.key, { ai: true })();
      return voiceCfg().enabled && !SELF_GUARD.mismatch && voiceJobStillAllowed(job);
    } catch { return false; }
  }
  function deliverSongV2(key, info, assertAllowed) {
    return sendSongSegments(key, info, {
      assertAllowed,
      send: sendVoiceForV2,
      reserve: (target, count) => {
        const vc = voiceCfg();
        return voiceBudgetCheck(target, { ...vc,
          maxPerMinute: Math.max(vc.maxPerMinute, count),
          maxPerHour: Math.max(vc.maxPerHour, count)
        });
      }
    });
  }
  const singOutbox = createSingOutbox({
    authorized: songTaskAllowed,
    render: source => singSong(ROOT, { source, onLog: log }),
    deliver: deliverSongV2,
    notify: async (key, text) => sendToQQ(key, text, { ai: true }),
    record: voiceStatLine,
    log
  });
  function enqueueSingV2(key, sources, identity = voiceTaskIdentity(key)) {
    return messageSendQueue.runDetached(() => singOutbox.enqueue(key, sources, identity));
  }
  // 预热：意图命中「想听她说/唱」时提前把 TTS 拉起来，把 35 秒冷启动藏进她打字的时间窗。
  let voicePrewarmAt = 0;
  function prewarmVoiceServiceV2(reason = 'wake') {
    try {
      if (!voiceCfg().enabled) return;
      const tc = ttsCfg();
      if (!tc.enabled || tc.engine !== 'clone') return;
      const now = Date.now();
      if (now - voicePrewarmAt < 60000) return;
      voicePrewarmAt = now;
      setVoiceIdleMinutes(tc.idleStopMinutes);
      ensureCloneService(tc)
        .then(() => { touchVoiceService('prewarm'); log('[voice] 预热完成（' + reason + '）'); })
        .catch((e) => log('[voice] 预热失败（不影响正文）：' + String(e?.message || e).slice(0, 100)));
    } catch { /* 预热永远不该影响正文 */ }
  }
  // 常用短句：命中率最高的一批。它们进缓存时忽略情绪签名（短句本来不随情绪变），
  // 这样「嗯」「好呀」永远是同一个缓存文件，不再因为情绪档变化重算一遍。
  const COMMON_VOICE_PHRASES = ['嗯，我在呢', '好呀', '晚安啦', '知道啦', '让我看看', '等一下哦', '真的假的', '谢谢你', '好哒', '不客气', '早呀', '抱抱'];
  let phrasePrewarmAt = 0;
  function maybePrewarmPhrasesV2() {
    try {
      const now = Date.now();
      if (now - phrasePrewarmAt < 30 * 60000) return;
      // 只在「刚才真的合成过」的 10 分钟内补热，服务已经凉了就不许为它单独唤醒（那会白占 2GB）。
      if (!voiceOutbox.stats.lastAt || now - voiceOutbox.stats.lastAt > 10 * 60000) return;
      if (voiceOutbox.size() || singOutbox.busy) return;
      const tc = ttsCfg();
      if (!tc.enabled || tc.engine !== 'clone') return;
      phrasePrewarmAt = now;
      const convKey = voiceOutbox.stats.lastKey || '';
      (async () => {
        let fresh = 0;
        let reused = 0;
        for (const p of COMMON_VOICE_PHRASES) {
          if (voiceOutbox.size() || singOutbox.busy) break;
          try {
            const r = await synthesizeVoiceForV2(p, { convKey, prewarm: true });
            if (r?.cached) reused += 1; else fresh += 1;
          } catch (e) {
            log('[voice] 短句预合成中断：' + String(e?.message || e).slice(0, 80));
            break;
          }
        }
        log('[voice] 常用短句预热：新合成 ' + fresh + ' 条，已有 ' + reused + ' 条');
        voiceStatLine({ ev: 'prewarm', made: fresh, cached: reused });
      })();
    } catch {}
  }
  // 正文里的 [voice:要说的话] / [语音:要说的话] / [sing:歌名或链接]：
  // 桥接用本机 TTS 合成后单独发语音条，唱歌走后台唱完分段发。
  // 作用是给模型一条「不需要额外工具就能开口」的路——MCP 侧 qq_send_voice 是否挂在
  // 她的工具面里取决于 MCP 进程启动时的开关，标记法不受这个限制。
  //
  // 可选参数（2026-12-08）：[voice:sweet:文本] 指定音色档、[voice:ja:文本] 指定语种，
  // 可叠加 [voice:sweet:ja:文本]。只有白名单里的词才当参数，其余整段照旧当正文念。
  // 解析器在 src/voice-marks.js（纯函数、有单测）；这里只保留 bridge 内的旧别名。
  function parseVoiceMarkersV2(text) {
    return parseVoiceMarkers(text);
  }

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null, audience = null, beforeSubmit) {
    const key = kind + ':' + id;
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
    const voiceSplit = parseVoiceMarkersV2(rawMessage);
    if (voiceSplit.degraded) log(`[voice] ${key} 有 ${voiceSplit.degraded} 条超长或超额标记改为文本`);
    // 表情包标记 [sticker:名字]：先剥出来，正文照常发，标记本身绝不进 QQ 气泡。
    const stickerSplit = parseStickerMarkers(voiceSplit.text);
    if (voiceSplit.texts.length || voiceSplit.songs.length || stickerSplit.refs.length)
      audience={...(audience || resolveReplyAudienceV2(key,{replyToMessageId,atUserId})),mediaTask:crypto.randomUUID()};
    if (voiceSplit.texts.length && mediaBlocked(key,'voice',audience,true)) {
      if (!stickerSplit.text.trim()) stickerSplit.text=voiceSplit.texts.map(item=>item.text).join(' ');
      voiceSplit.texts=[];
    }
    const mediaCount=voiceSplit.songs.length+stickerSplit.refs.length;
    if (voiceSplit.songs.length && mediaBlocked(key,'sing',audience,true)) voiceSplit.songs=[];
    if (stickerSplit.refs.length && mediaBlocked(key,'sticker',audience,true)) stickerSplit.refs=[];
    const plainMessage = varyIfRepeated(kind + ':' + id, stickerSplit.text, { commit: false });
    if (plainMessage) segments.push({ type: 'text', data: { text: escapeCqText(plainMessage) } });
    // 在等正文、贴纸或合成回执之前锁定任务归属，避免将旧回复排入新会话。
    const identity = (voiceSplit.texts.length || voiceSplit.songs.length) ? {...voiceTaskIdentity(key),audience} : null;
    function enqueueAudio() {
      if (!voiceCfg().enabled) return;
      if (voiceSplit.texts.length) enqueueVoiceV2(key, voiceSplit.texts, { atUserId, replyToMessageId, audience }, identity);
      if (voiceSplit.songs.length) enqueueSingV2(key, voiceSplit.songs, identity);
    }
    if (!plainMessage && stickerSplit.refs.length) {
      const stickers = await sendStickerRefs(kind, id, stickerSplit.refs, segments, beforeSubmit, audience);
      if (!stickers.length) throw new Error('表情包没有发出');
      if (audience) emotionReplay.reply(key, audience, 'sticker',null,{stickerMood:stickers.stickerMood});
      enqueueAudio();
      return { ...stickers[0], stickerOnly: true };
    }
    if (!plainMessage) {
      if (!voiceSplit.texts.length && !voiceSplit.songs.length) throw new Error(mediaCount ? '对方已拒绝这类媒体，请改用文字回复' : '没有可发送的内容');
      if (!voiceCfg().enabled) throw new Error('语音发送已关闭');
      if (!voiceSplit.texts.length) {
        enqueueSingV2(key, voiceSplit.songs, identity);
        return { singing: true, queued: true, key };
      }
      let firstDelivery = null;
      let firstError = null;
      // 这条路径要回执（工具调用方在等 sent），所以保持同步；正文+语音那条已改后台队列。
      for (const item of voiceSplit.texts.slice(0, 2)) {
        try {
          const made = await synthesizeVoiceForV2(item.text, {
            convKey: kind + ':' + id,
            atUserId,
            replyToMessageId,
            audience,
            profileOverride: item.profile,
            langOverride: item.lang
          });
          // 【2026-12-08】降级不再静默：克隆失败回退 edge 时嗓子已经换人了，必须留痕。
          if (made.degraded) log('[voice] ⚠ 降级为 edge 通用音色（' + String(made.degraded.reason || made.degraded).slice(0, 80) + '）：' + key);
          const delivery = await sendVoiceDirectV2(key, made.path, firstDelivery ? [] : segments, () => {
            if (!voiceJobStillAllowed({ key, ...identity })) throw new Error('语音任务已失效');
            if (!firstDelivery) beforeSubmit?.();
          });
          const unconfirmed = delivery.sendStatus === 'unconfirmed';
          if (!unconfirmed && audience) emotionReplay.reply(key, audience, 'voice', made.moodBias);
          voiceStatLine({ ev: 'send', key, chars: item.text.length, profile: item.profile || null, lang: item.lang || null, cached: !!made.cached, degraded: made.degraded ? String(made.degraded.reason || made.degraded).slice(0, 100) : null, ok: !unconfirmed, sendStatus: unconfirmed ? 'unconfirmed' : 'sent', inline: true });
          firstDelivery ??= { ...delivery, voiceOnly: true, ...(made.degraded ? { degraded: String(made.degraded.reason || made.degraded).slice(0, 120) } : {}) };
          if (unconfirmed) {
            // 第一条或后续语音都可能已抵达。暂停本批，让调用方先核对再决定是否补发。
            return { ...firstDelivery, sendStatus: 'unconfirmed' };
          }
        } catch (error) {
          if (isGroupReplyCancellation(error)) throw error;
          firstError ??= error;
          log('[voice] 标记语音发送失败: ' + (error?.message || error));
          voiceStatLine({ ev: 'send', key, chars: item.text.length, ok: false, inline: true, err: String(error?.message || error).slice(0, 140) });
        }
      }
      if (!firstDelivery) throw firstError;
      if (voiceSplit.songs.length) enqueueSingV2(key, voiceSplit.songs, identity);
      return firstDelivery;
    }
    const delivery = await messageTransport.postOneBot(kind, id, segments, {
      timeoutMs: 15000, info: { kind: 'text', preview: plainMessage }, beforeSubmit
    });
    if (delivery.status === 'unconfirmed') return { sendStatus: 'unconfirmed', error: delivery.error };
    if (delivery.status !== 'sent') throw deliveryError(delivery);
    // 正文发出去了，再补语音条（最多两条，失败只记日志，不影响已送达的正文）。
    if (plainMessage) {
      rememberSentText(key, plainMessage);
      if (audience) emotionReplay.reply(key, audience, 'text',null,{length:plainMessage.length});
    }
    enqueueAudio();
    // 正文发出去了，再补表情：一条回复最多带一张，失败只记日志，不影响已经送达的正文。
    if (stickerSplit.refs.length > 0) {
      try {
        const stickers = await sendStickerRefs(kind, id, stickerSplit.refs.slice(0, 1), [], undefined, audience);
        if (audience && stickers.length) emotionReplay.reply(key, audience, 'sticker',null,{stickerMood:stickers.stickerMood});
      } catch (error) { log('[表情包] 正文已送达，附加表情未确认', key, error.message); }
    }
    return delivery.data;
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
      // 抽帧临时目录：默认由 video-frames.js 自己挑 state/media-tmp，配置里可显式指定。
      tmpDir: m.videoTmpDir || null,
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
  /**
   * 视频文件头：MP4/MOV 的 `ftyp`（offset 4）与 WebM/MKV 的 EBML（1A 45 DF A3）。
   *
   * 【2026-12-07 加·走错通道】线上有人把 66.7MB 的 MP4 交给图片通道，旧实现只按扩展名判、
   * 不是 state 下的一律套 12MB 图限，回一句「文件过大（66.7MB，上限 12MB）」——
   * 既没说这是视频，也没告诉人该用哪条通道。现在按内容认视频，直接分流到视频/GIF 通道。
   */
  // 【2026-12-07 复核】ftyp 不是视频专属：AVIF/HEIF 图片同样是 ftyp 容器。
  // 不排除它们就会把一张 AVIF 当 MP4 塞进视频通道（必失败），或者反过来把视频当图片。
  const FTYP_IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1', 'heif']);

  function looksLikeVideoBuffer(buf) {
    if (!buf || buf.length < 12) return false;
    if (buf.toString('ascii', 4, 8) === 'ftyp') {
      const brand = buf.toString('ascii', 8, 12).trim().toLowerCase();
      return !FTYP_IMAGE_BRANDS.has(brand);
    }
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }

  /** ftyp 容器如果是图片（AVIF/HEIF），返回品牌名；否则空串。 */
  function ftypImageBrand(buf) {
    if (!buf || buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return '';
    const brand = buf.toString('ascii', 8, 12).trim().toLowerCase();
    return FTYP_IMAGE_BRANDS.has(brand) ? brand : '';
  }

  function readHeadBytes(file, n = 16) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(n);
        const read = fs.readSync(fd, buf, 0, n, 0);
        return buf.subarray(0, read);
      } finally { fs.closeSync(fd); }
    } catch { return Buffer.alloc(0); }
  }

  /** 只读文件头 16 字节判视频，别为了一次判断把 66MB 读进内存。 */
  function sniffFileIsVideo(file) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(16);
        const read = fs.readSync(fd, buf, 0, 16, 0);
        return looksLikeVideoBuffer(buf.subarray(0, read));
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  }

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

  // Reuse recent image bytes between viewing, saving, and source lookup.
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
    const label = String(media?.file || media?.url || '').slice(0, 80);
    let fetched;
    try {
      fetched = await fetchOneBotVideo(media);
    } catch (error) {
      // 失败必须留痕：原来这里是静默的，线上只能听到她一句「视频看不到」，
      // 既分不清下载失败还是 ffmpeg 失败，也不知道试过哪些地址、卡在哪个目录。
      log(`[media] 视频下载失败 ${label}：${error?.message ?? error}`);
      return { error: `视频下载失败：${error?.message ?? error}` };
    }
    const mb = ((fetched.buffer?.length || 0) / 1048576).toFixed(1);
    const grid = await videoToFrameGrid(fetched.buffer, {
      ...videoLimits,
      mimeType: fetched.mimeType || 'video/mp4',
      file: media.file
    });
    if (!grid.ok) {
      log(`[media] 视频抽帧失败 ${label}（${mb}MB）：${grid.error}`);
      return { error: `视频抽帧失败：${grid.error}` };
    }
    log(`[media] 视频抽帧成功 ${label}（${mb}MB）：${grid.note}`);
    return { buffer: grid.buffer, mimeType: grid.mimeType, note: grid.note };
  }

  // ── 生成图质量闸（2026-12-05）──────────────────────────────────────────────
  // 出图入口（comfy_draw / comfy_graph / comfy_upscale）跑 tools/qa.py 时会按内容 sha256
  // 记账；这里在真正发出去之前按**同一份哈希**再查一次，保证「记录对应的是这张图」：
  //   · 网图直链、QQ 上传原图、refs/pick 素材、视频 → 原行为，不过闸；
  //   · 老生成图（改造前没有记录的）→ 当场补跑一次 qa.py 复审，真合格才放（兼容策略）；
  //   · FAIL → 不发；NEED_EYES 没有绑定本文件的复核确认 → 不发；
  //   · 记录缺失/自检跑不起来/超时 → 不发（状态未知不许当通过）。
  // 只拦本地生成图，不动 QQ 媒体路由的其它分支（视频、网图、媒体保存）。
  const QA_LEDGER_DIR = path.join(STATE_DIR, 'image-qa');
  const QA_SCRIPT = path.join(ROOT, 'tools', 'qa.py');
  const QA_OUT_DIR = path.join(ROOT, 'refs', 'out');
  // 按顺序试：显式配置 > DSH 运行时 python > ComfyUI venv（有 numpy/PIL，YOLO 也在这边）
  const QA_PY_CANDIDATES = [
    process.env.QQB_QA_PYTHON,
    process.env.DSH_PYTHON,
    path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
    'python',
  ].filter(Boolean);

  function readQaRecord(sha) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(QA_LEDGER_DIR, sha + '.json'), 'utf8'));
      return rec && typeof rec === 'object' ? rec : null;
    } catch { return null; }
  }

  function runQaAsync(file, timeoutMs = 180000) {
    return new Promise((resolve) => {
      const tryAt = (i) => {
        if (i >= QA_PY_CANDIDATES.length) return resolve(null);
        execFile(QA_PY_CANDIDATES[i], [QA_SCRIPT, '--json', '--record', '--', file], {
          cwd: ROOT, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        }, (err, stdout) => {
          if (err && err.code === 'ENOENT') return tryAt(i + 1);
          try {
            const arr = JSON.parse(String(stdout || '').trim() || '[]');
            resolve(Array.isArray(arr) && arr.length ? arr[0] : null);
          } catch { resolve(null); }
        });
      };
      tryAt(0);
    });
  }

  // 【2026-12-20 云端兜底】云端成片（工作区 dsh-image-gen、DSH vault/attachments、带 dsh_cloud
  // 或侧车 sha 命中）也必须过同一份 QA 记录。云端识别来自发图路由注入的 opts.cloudProvenance
  // （bridge.js 的离线 VM 夹具会剥掉 import，新模块未在夹具白名单里，直接 import 会让夹具缺绑定），
  // 这里只消费纯函数；不改变本地图/非生成图的既有判定。
  async function imageQualityGate(absPath, buffer, opts = {}) {
    const cloudApi = opts.cloudProvenance || null;
    const cloudPath = Boolean(cloudApi?.isCloudImagePath?.(absPath));
    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const cloudSidecar = !cloudPath && Boolean(cloudApi?.isCloudImageSha?.(sha, opts.provenanceFile));
    const cloudRequest = opts.cloudHint === true;
    const det = detectGenerated(buffer, {
      filePath: absPath, outDir: QA_OUT_DIR,
      cloudPath, cloudMarker: cloudSidecar || cloudRequest,
    });
    if (!det.generated) return { allow: true, code: 'not_generated', why: det.why, provenance: 'not_generated' };
    const cls = cloudApi?.classifyCloudProvenance?.({ cloudPath, cloudSidecar, cloudRequest, why: det.why })
      || { cloud: det.why === 'cloud_metadata', provenance: det.why === 'cloud_metadata' ? 'cloud_metadata' : 'local' };
    let entry = readQaRecord(sha);
    if (!entry) {
      // 兼容旧图：没有记录就当场复审一次（qa.py 自己会把记录写进去），不拿「没记录」当通过。
      const rec = await runQaAsync(absPath);
      entry = readQaRecord(sha) || (rec && String(rec.sha256 || '') === sha ? rec : null);
      if (!entry) {
        log(`[发图] 质量闸：${path.basename(absPath)} 没有可用的质量记录（qa.py 没输出），按未知拦下`);
      }
    }
    const decision = imageSendDecision(entry, { generated: true, fileSha: sha });
    if (cls.cloud && typeof cloudApi?.recordCloudImage === 'function') {
      // 侧车只记来源，不参与也不改变 QA 判定；写失败绝不影响发图结果。
      try {
        cloudApi.recordCloudImage(sha, {
          provenance: cls.provenance, why: det.why, path: absPath,
          verdict: decision.verdict, score: Number.isFinite(entry?.score) ? entry.score : undefined,
          bytes: buffer.length,
        }, opts.provenanceFile);
      } catch { /* 侧车失败安全 */ }
    }
    return { ...decision, why: det.why, provenance: cls.provenance, cloud: cls.cloud };
  }

  // ── 大肥鱼表情包（dsh-nekowhale-stickers 的桥接侧落地）────────────────────
  // 正文里的 [sticker:名字] 由 ./nekowhale-stickers.js 解析并懒下载到 state/nekowhale/packs/，
  // 这里只负责「名字 → 一张 image 段发出去」。OneBot/NapCat 认 image 段的 sub_type:1 为表情，
  // 个别实现不认就退回普通图片段（同一张图，只是可能显示成图片而非收藏表情）。
  const STICKER_MAX_BYTES = 12 * 1024 * 1024;

  async function onebotPostMessage(kind, id, segments, timeoutMs = 20000, beforeSubmit) {
    const info = segments.at(-1)?.type === 'record'
      ? { kind: 'voice', preview: '[语音]' }
      : { kind: 'sticker', preview: '[表情包]' };
    const delivery = await messageTransport.postOneBot(kind, id, segments, { timeoutMs, info, beforeSubmit });
    if (delivery.status !== 'sent') throw deliveryError(delivery);
    return delivery.data;
  }

  /** 把若干表情引用（名字/情绪/情绪码/stem）实际发到会话里。最多两张，单张失败不影响其它。 */
  async function sendStickerRefs(kind, id, refs, leadingSegments = [], beforeFirstSubmit, audience = {}) {
    // 2026-11-05 审计修复：表情包也是出站消息，静默期不该漏出去。
    const assertAllowed = captureSendGuard(kind + ':' + id, { ai: true });
    assertAllowed();
    const delivered = [];
    const stickerKey=kind+':'+id;
    if (!audience.mediaTask && mediaBlocked(stickerKey,'sticker',audience,true)) return delivered;
    function beforeSubmit() {
      assertAllowed();
      if (mediaBlocked(stickerKey,'sticker',audience)) throw Error('表情授权已失效');
      if (!delivered.length) beforeFirstSubmit?.();
    }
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
        const head = delivered.length ? [] : leadingSegments;
        const b64 = 'base64://' + buffer.toString('base64');
        // 2026-11-09 修复：表情包也是出站消息，原来接住返回值就丢了 —— 出站 id 台账里一条表情都没有，
        // 发出去的表情包永远撤不回（和 10510「所有出站路径都记账」的承诺相反）。
        try {
          const sent = await onebotPostMessage(kind, id, [...head, { type: 'image', data: { file: b64, sub_type: 1 } }], 20000, beforeSubmit);
          delivered.push(sent);
        } catch (error) {
          if (error.deliveryStatus !== 'failed' || !/sub_type/i.test(String(error?.message ?? ''))) throw error;
          const sent = await onebotPostMessage(kind, id, [...head, { type: 'image', data: { file: b64 } }], 20000, beforeSubmit);
          delivered.push(sent);
        }
        delivered.stickerMood=String(item.mood || item.emotion || (Array.isArray(item.tags) && item.tags.find(tag=>/^(开心|难过|生气|平静|害羞|得意|委屈|无聊|疲惫|惊讶)$/.test(tag))) || '').slice(0,20);
        log('[表情包] 已发送 ' + item.stem + '（' + Math.round(buffer.length / 1024) + 'KB）→ ' + kind + ':' + id);
      } catch (error) {
        if (isGroupReplyCancellation(error)) throw error;
        if (error.deliveryStatus === 'unconfirmed' && !delivered.length) throw error;
        log('[表情包] 发送「' + ref + '」失败: ' + (error?.message ?? error));
      }
    }
    return delivered;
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
      return `\n【图片/表情/视频】本条消息有 ${mediaList.length} 个媒体（消息 ID=${messageRef}）。想看画面用 mcp__snowluma__qq_get_message_images。`;
    }
    return `\n【图片/表情/视频】本条消息包含 ${mediaList.length} 个图片/表情/视频（消息ID=${messageRef}）。`;
  }


  const hotTrendCache = { at: 0, text: '' };
  const HOT_TREND_TTL_MS = 30 * 60e3;
  let hotTrendTimer = null;
  function syncHotTrendTimer() {
    if (!dshReady || currentMode !== 'reserved2') {
      if (hotTrendTimer !== null) clearInterval(hotTrendTimer);
      hotTrendTimer = null;
      return;
    }
    if (hotTrendTimer !== null) return;
    void refreshHotTrend();
    hotTrendTimer = setInterval(() => { void refreshHotTrend(); }, HOT_TREND_TTL_MS);
    hotTrendTimer.unref?.();
  }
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

  function messageWasRecalled(key, ref) {
    const canonical = canonicalV2Key(baseKeyOfConv(key));
    if (!canonical || !ref) return false;
    if (recalledMessageRefs.has(incomingRef(canonical, ref))) return true;
    const st = socialV2.conversations.get(canonical);
    return !!st && [st.recentMessages, st.unread, st.pendingCatchup].some((items) =>
      items?.some((m) => m?.recalled && (String(m.messageId ?? '') === ref || String(m.seq ?? '') === ref)));
  }

  /**
   * 网关侧兜底：本地缓冲里没有这条消息的 media（引用的是很老的消息、或桥接重启后被裁掉），
   * 就用 get_msg 现取一次，从消息段里重新抽 media，并做归属校验（防止跨会话读取）。
   */
  async function findMessageSegmentsLive(key, ref) {
    const refStr = String(ref ?? '').trim();
    const km = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    const numericId = Number(refStr);
    if (!km || !refStr || !Number.isSafeInteger(numericId) || messageWasRecalled(key, refStr)) return [];
    try {
      const raw = await bot.getMessage(numericId);
      if (!raw || messageWasRecalled(key, refStr)) return [];
      if (km[1] === 'group') {
        const gid = String(raw.group_id ?? raw.groupId ?? '');
        if (gid !== km[2]) return [];
      } else {
        const uid = String(raw.user_id ?? raw.userId ?? raw?.sender?.user_id ?? raw?.sender?.userId ?? '');
        if (uid !== km[2] || raw.group_id || raw.groupId || raw.message_type === 'group') return [];
      }
      const segs = raw.message ?? raw.raw_message ?? [];
      return Array.isArray(segs) ? segs : [];
    } catch (error) {
      log(`[media] 网关补取消息失败 ${key}#${refStr}: ${error?.message ?? error}`);
      return [];
    }
  }

  async function findMessageMediaLive(key, ref) {
    return reclassifyVideo(extractMediaFromSegments(await findMessageSegmentsLive(key, ref)));
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr || messageWasRecalled(key, refStr)) return [];
    // 二代：消息对象上直接带 media（仅在确实存在二代会话状态时读取，避免为 gen1 创建影子状态）
    if (currentMode === 'reserved2' || socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st) {
          // Unread can outlive the recent window. Compact model views retain
          // handles instead of transport URLs, so both buffers must resolve.
          for (const messages of [st.recentMessages, st.unread, st.pendingCatchup]) {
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
      assertSelfGuard(key);
      if (ai && (shouldBlockSilentReply(key) || (currentMode === 'reserved2'
          && (socialV2.paused || cfg.socialV2?.enabled === false)))) {
        throw new Error('发送已取消：AI 已暂停、关闭或进入静默模式');
      }
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
      if (explicitAllow && currentMode === 'closed-agent') {
        const [kind, id] = baseKeyOfConv(key).split(':');
        if (!allowed(kind, id, cfg)) throw new Error('发送已取消：目标已不在白名单');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  // ── 上下文轮换（2026-11-12） ─────────────────────────────────────────
  // 群聊的 DSH 历史超过预算时，空闲期间归档旧会话，下次唤醒从 QQ 快照接着聊。
  const CONTEXT_ROTATE_TOKENS = (() => {
    const raw = cfg.dsh?.contextRotateTokens;
    if (raw === 0 || raw === '0' || raw === false) return 0;   // 显式关掉
    const n = Number(raw ?? 200000);
    return Number.isFinite(n) && n > 0 ? n : 200000;
  })();
  function rotateOversizedContextV2(key) {
    if (!CONTEXT_ROTATE_TOKENS || !dshReady || currentMode !== 'reserved2' || !key.startsWith('group:') || key !== baseKeyOfConv(key)) return;
    const sid = state.sessions[key];
    if (!sid || !isCurrentSession(key, sid)) return;
    const used = tokenLedger.latestContextTokens(sid);
    if (used < CONTEXT_ROTATE_TOKENS) return;
    const st = socialV2.conversations.get(key);
    if (!st || isConversationBusyV2(key, st) || deliveryLocks.has(sid) || deliveryCursors.get(sid)?.inflightTurn) return;
    // 群聊与私聊共用基础令牌。轮换会废止旧令牌，需等回合空闲。
    if (!retireSessionOne(key, sid, { preserveConversation: true })) return;
    log(`[轮换] ${key} 上下文 ${Math.round(used / 1000)}k token ≥ 阈值 ${Math.round(CONTEXT_ROTATE_TOKENS / 1000)}k，旧会话交由归档`);
    appendActivity(`${key} 上下文轮换（${Math.round(used / 1000)}k token）`);
  }

  function rotateOversizedContexts() {
    for (const key of Object.keys(state.sessions)) {
      if (Date.now() - (v2LastTurnEndAt.get(key) ?? 0) >= 180000) rotateOversizedContextV2(key);
    }
  }
  const contextRotateTimer = setInterval(() => {
    try { rotateOversizedContexts(); }
    catch (error) { log('[轮换] 检查失败：' + (error?.message ?? error)); }
  }, 60000);
  contextRotateTimer?.unref?.();

  // ── 网关瞬时错误自动重来（2026-11-12） ──────────────────────────────
  // 502 / DNS 解析失败 / 连接重置这类失败跟她说的话无关，以前整轮直接作废：
  // 群里看到的就是「她明明该回，却一个字都没有」。这里只在「这一轮确实是 QQ 消息
  // 叫醒的」前提下重来，最多两次、15s/30s 退避；GUI 手打的回合不重来。
  const TRANSIENT_TURN_ERROR_RE = /(?:\b50[234]\b)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|getaddrinfow|socket hang up|fetch failed|network error|连接被重置|请求超时/i;
  const turnRetryTimers = new Map();
  const turnRetryState = new Map();
  function scheduleTransientTurnRetry(key, detail, origin) {
    const text = String(detail?.message ?? detail ?? '');
    if (!TRANSIENT_TURN_ERROR_RE.test(text)) return false;
    if (currentMode !== 'reserved2' && currentMode !== 'reserved') return false;
    if (!/@seq\d+/.test(origin?.wakeReason ?? '') || Date.now() - origin.at > 300000) return false;
    const rec = turnRetryState.get(key) ?? { n: 0, at: 0 };
    if (Date.now() - rec.at > 600000) rec.n = 0;
    if (rec.n >= 2) return false;
    rec.n += 1;
    rec.at = Date.now();
    turnRetryState.set(key, rec);
    if (turnRetryTimers.has(key)) clearTimeout(turnRetryTimers.get(key));
    const delay = 15000 * rec.n;
    const timer = setTimeout(() => {
      turnRetryTimers.delete(key);
      let sessionId = null;
      try { sessionId = state?.sessions?.[key] ?? null; } catch { sessionId = null; }
      if (!sessionId || sessionId !== origin.sessionId || !isCurrentSession(key, sessionId)) return;
      const prompt = '【上一轮没发出去】模型网关在你上一轮中途报错，那段话没有发到 QQ。'
        + '请重新处理刚才那条消息：先 qq_get_unread_messages 看未读，再 qq_send_message / qq_reply 把要说的发出去；'
        + '已经发过的内容不要重复。';
      submitBridgePrompt(sessionId, [{ type: 'text', text: prompt }], { wakeReason: origin.wakeReason })
        .then(() => log(`[重试] ${key} 网关报错后已重新投递（第 ${rec.n} 次）`))
        .catch((error) => log(`[重试] ${key} 重新投递失败：${error?.message ?? error}`));
    }, delay);
    timer?.unref?.();
    turnRetryTimers.set(key, timer);
    log(`[重试] ${key} 网关瞬时错误，${Math.round(delay / 1000)}s 后自动重来（第 ${rec.n} 次）`);
    return true;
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
      // 【2026-11-18 修·P1】判定跑在归一化形式上（NFKC / 去零宽 / base64），脱敏却跑在原文上：
      // 全角斜杠、零宽字符、base64 伪装的路径能判中，但 SENSITIVE_RE.source 在原文上一个字符都替不掉，
      // 结果 out = redacted 等于原文，照发并写进 activity。这里改成脱敏无效就整条拦下。
      if (redacted === out || SENSITIVE_RE.test(redacted)) {
        log(`⚠️ 回复含疑似敏感片段且脱敏无法清除，已拦截 (${key})`);
        appendActivity(`${key} agent 回复含敏感片段（伪装写法），已拦截`);
        if (cfg.security?.interceptNotify !== false) {
          await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息被安全策略拦截，已记录并通知管理员。');
        }
        return false;
      }
      log(`⚠️ 回复含疑似敏感片段，已脱敏后发送 (${key})：${redacted.slice(0, 60)}`);
      appendActivity(`${key} agent 回复含敏感片段，已脱敏后发送`);
      out = redacted;
    }
    const result = await sendToQQ(key, out, { ai: true });
    return result.sent > 0 && result.failed === 0 && result.unconfirmed === 0;
  }

  // ── DSH 全局默认模型（agent-default-model）的读取与还原 ──────────────────
  // session/selectModel 在设置会话模型的同时，会把同一次选择写进 DSH 的全局默认
  // （~/.dsh/settings.yaml 的 agent-default-model）。控制台这两个选项的语义是
  // 「只作用于 QQ 的会话」，所以调用后必须把全局默认还原成调用前的快照，
  // 否则在控制台给 QQ 换模型会连带改掉 Web GUI 等其他会话的默认。
  const DSH_DEFAULT_MODEL_NS = 'agent-default-model';

  /** 把 settings 里的模型三元组规范化；缺 provider/model 视为无效。 */
  function modelTripleOf(layer) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return null;
    const provider = String(layer.provider ?? '');
    const model = String(layer.model ?? '');
    if (!provider || !model) return null;
    return { provider, model, reasoningEffort: layer.reasoningEffort ? String(layer.reasoningEffort) : '' };
  }

  function sameModelTriple(a, b) {
    return !!a && !!b
      && a.provider === b.provider
      && a.model === b.model
      && String(a.reasoningEffort ?? '') === String(b.reasoningEffort ?? '');
  }

  /** 读 DSH 全局默认模型：user 层写过就用它，否则回退解析值（与 settingFromDshNamespace 同语义）。 */
  async function readDshDefaultModel() {
    const described = unwrap(await api.settings.describe({}), 'settings.describe');
    const ns = (described?.namespaces ?? []).find((entry) => entry?.ns === DSH_DEFAULT_MODEL_NS);
    if (!ns) return null;
    const user = ns.user ?? {};
    const explicit = Object.keys(user).length > 0;
    return modelTripleOf(explicit ? user : ns.value);
  }

  /**
   * 把 selectModel 顺手写进全局默认的那次改动还原成快照。
   * 实测这次写入是异步的：调用后立刻 describe 还看不到，要等一拍才出现，
   * 所以先轮询等它追上来再写回。期间若默认被改成第三种值（有人在 GUI 里手改），
   * 就不动它，避免把用户的改动覆盖掉。
   * 返回 'unchanged' | 'restored' | 'foreign' | 'failed'。
   */
  async function restoreDshDefaultModel(snapshot, selection, retryDelayed = true) {
    if (!snapshot || sameModelTriple(snapshot, selection)) return 'unchanged';
    let current = await readDshDefaultModel().catch(() => null);
    for (let wait = 0; wait < 6 && !sameModelTriple(current, selection); wait += 1) {
      if (current && !sameModelTriple(current, snapshot) && !sameModelTriple(current, selection)) return 'foreign';
      await sleep(400);
      current = await readDshDefaultModel().catch(() => null);
    }
    if (!sameModelTriple(current, selection)) {
      // 写入比轮询窗口还慢（宿主负载高时会出现）：补一次延后复查，避免漏掉这一次污染。
      if (retryDelayed) {
        const timer = setTimeout(() => {
          void restoreDshDefaultModel(snapshot, selection, false).catch(() => {});
        }, 5000);
        timer.unref?.();
      }
      return 'unchanged';
    }
    const patch = { provider: snapshot.provider, model: snapshot.model };
    if (snapshot.reasoningEffort) patch.reasoningEffort = snapshot.reasoningEffort;
    try {
      await withTimeout(api.settings.update({ ns: DSH_DEFAULT_MODEL_NS, patch }), DSH_CONTROL_TIMEOUT_MS, 'settings.update');
      log(`已还原 DSH 全局默认模型为 ${snapshot.provider}/${snapshot.model}${snapshot.reasoningEffort ? ' (' + snapshot.reasoningEffort + ')' : ''}：控制台的模型与思考强度只作用于 QQ 会话`);
      return 'restored';
    } catch (error) {
      log(`⚠️ 还原 DSH 全局默认模型失败（QQ 的模型切换可能已带到其他会话）：${error?.message ?? error}`);
      return 'failed';
    }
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
    // RPC 在途时控制台可能再次切换模型，只能确认本次请求实际使用的版本。
    const selectionEpoch = modelSelectionEpoch;
    if (modelAppliedSessions.get(sessionId) === selectionEpoch) return 'applied';
    const provider = String(cfg.dsh?.provider || 'deepseek-official');
    const model = String(cfg.dsh?.model || 'deepseek-flash');
    const effort = String(cfg.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
    // 调用前的全局默认快照：selectModel 会顺手把它改掉，成功后要还原回去。
    const defaultModelSnapshot = await readDshDefaultModel().catch(() => null);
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
          modelAppliedSessions.set(sessionId, selectionEpoch);
          log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
          // 这条 selectModel 会把同一组值写进 DSH 全局默认，立即还原，保证只作用于 QQ 会话。
          await restoreDshDefaultModel(defaultModelSnapshot, {
            provider, model, reasoningEffort: plan.effort ? effort : ''
          });
          return 'applied';
        } catch (error) {
          lastError = error;
          if (corruptStoredSession(error) === sessionId) return 'corrupt';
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
      modelAppliedSessions.set(sessionId, selectionEpoch);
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
      retireSession(slot, existing);
      existing = state.sessions[slot];
    }
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(slot, existing)) {
        retireSession(slot, existing);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'corrupt') {
          if (epoch !== sessionEpoch || !isCurrentSession(slot, existing)) throw new Error('会话已更换，停止恢复旧会话');
          retireSessionOne(slot, existing, { preserveConversation: true, keepStoredLog: true });
          log('[自愈] 当前会话日志损坏，保留旧日志并重新建立会话');
        } else if (applied === 'not-found') {
          log(`会话 ${slot} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(slot, existing);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(slot, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    // 并发创建合并、跨代隔离与过期丢弃统一交给纯模块 session-creation.js；
    // 这里只注入权限、preset 校验、状态提交与归档副作用。
    return sessionCreation.ensure({
      slot, epoch, policy,
      isAllowed: () => isSessionAllowedInCurrentMode(key),
      isCurrent: () => epoch === sessionEpoch && policy === sessionPolicy(slot),
      existing: () => {
        const sid = state.sessions[slot];
        return sid && isCurrentSession(slot, sid) ? sid : null;
      },
      create: async () => {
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
        return sessionId;
      },
      commit: async (sessionId) => {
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
      },
      discard: async (sessionId) => {
        if (state.sessions[slot] === sessionId) {
          retireSession(slot);
          return;
        }
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
      },
      onDiscard: (sessionId) => {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
      },
      allowedError: () => new Error(`当前模式不允许会话 ${key}`),
      staleError: () => new Error('会话创建期间已重置或权限已变化'),
      discardError: () => new Error('会话创建期间已重置，丢弃新会话'),
    });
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
    pendingGuards: new Map(),      // key -> Set<guard>：带守卫的排程，取消时统一置 cancelled
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  // 已入库的 QQ messageId（全局有界 LRU）。用于把重复投递的同一条消息变成幂等操作
  // —— 上游健康检查 / WS 重连 / 网关重试都会重复投递，不去重会让 unread 虚高、
  // 已读水位多走一格（水位只增不减，走多了就再也回不来）。
  const seenMessageIds = createMessageIdHistory();
  const incomingRef = (key, messageId) => messageId ? key + '\0' + messageId : '';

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

  const {
    normalizeSpeakerIds: normalizeSpeakerIdsV2, WAKE_TRIGGER_KEYS, pickWakeTriggers: pickWakeTriggersV2,
    wakeReasonBase, wakeReasonSeq, wakeReasonWithSeq, isDirectedWakeReason
  } = groupWakePolicy;
  const { ensureMemoryBucket: memoryBucketOf, memoryBucketSnapshot } = groupMemoryPolicy;
  const groupState = createGroupState({
    cfg, fs, SOCIAL_V2_FILE, atomicWriteTextSynced, rememberAgentToken, log,
    canonicalV2Key, baseKeyOfConv, configWakeConfigForV2, clearTimeout,
    scheduleProactiveCheckV2: key => scheduleProactiveCheckV2(key),
    setupSleepTimerV2: key => setupSleepTimerV2(key)
  });
  const {
    socialV2, seenForwardIds, getSocialV2State, peekSocialV2State, loadSocialV2State, saveSocialV2State,
    defaultWakeConfigV2, refreshAllDefaultWakeConfigsV2, ensureWakeableV2
  } = groupState;
  const {
    appendSocialV2Message, appendSocialV2Poke, recordSentMessagesV2, formatParticipationV2,
    suggestQuietMsV2, autoAckDisplayedV2, requestedReadThroughSeqV2, buildWakeSnapshotV2, buildTimeSenseLine
  } = createGroupHistory({
    cfg, getSocialV2State, saveSocialV2State, v2ToolEnabled, log,
    conversationKey, incomingRef, seenMessageIds, seenForwardIds, prefetchForward,
    looksLikeVideo, sanitizeMediaSummary, redactKnownTokensOnly,
    onSelfSpoke(key, now) {
      if (!emotionCfgOf(cfg).enabled) return;
      const care = pendingConcern.get(key);
      pendingConcern.delete(key);
      if (care && now-care.at<180000) {
        const recent=socialV2.conversations.get(key)?.recentMessages || [];
        const last=recent.findLast(m=>!m.isSelf && !m.recalled);
        const sent=recent.findLast(m=>m.isSelf && !m.recalled);
        const target=sent?.inReplyToSeq ? findV2MessageBySeq(socialV2.conversations.get(key),sent.inReplyToSeq) : last;
        if (String(target?.userId)===String(care.target) && sent?.time>=care.at &&
            /考试|面试|比赛|康复|约定|怎么样|还好吗|顺利|好点|最近|还好吧/.test(sent.plain||''))
          finishConcern(emotionStore,key,care.target,now);
      }
      noteSelfSpoke(emotionStore, key, now);
      saveEmotionStore();
    }
  });
  const {
    beginWakeV2, cancelPendingWakeV2, scheduleWakeV2, scheduleCatchupWakeV2, replayPendingWakeReasonsV2, setupSleepTimerV2,
    scheduleProactiveCheckV2, clearSocialV2Timers, scheduleReplyCheckV2, cancelReplyCheckV2, deferBusyWakeV2
  } = createGroupScheduler({
    emotionInitiative: (key,target) => expressionFor(emotionStore, key, emotionCfgOf(cfg), target, Date.now(), !!target && String(target)===String(cfg.ownerQQ))?.initiative ?? 0.5,
    cfg, socialV2, getMode: () => currentMode, getSocialV2State, saveSocialV2State, ensureWakeableV2,
    isSessionAllowedInCurrentMode, v2ToolEnabled, isConversationBusyV2, busyReasonV2, scopeOwnerFor,
    beforeWake: (key) => rotateOversizedContextV2(baseKeyOfConv(key)),
    sendWakePromptV2: (...args) => sendWakePromptV2(...args), boundedTimerDelay, log, setTimeout, clearTimeout
  });

  // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
  // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
  // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
  //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
  // ── 收尾语气与「主人命令」两条正则都在 src/group-wake.js ────────────────────────
  // 这里只留 ownerSleepCommandV2 / hasExplicitEndV2 两个入口；别再往桥接里放第二份正则：
  // 两份定义一旦漂移，就会出现「模块判她能睡、桥接却把她拦回去」这种最难查的分歧。
  function ownerSleepCommandV2(st) {
    return groupWakePolicy.ownerSleepCommand(st, cfg?.ownerQQ);
  }

  function hasExplicitEndV2(st) {
    return groupWakePolicy.hasExplicitEnd(st);
  }

  // 两份唤醒配置在「配置语义」上是否相同（配合幂等提交）：只比行为字段，绝不比运行态，
  // 否则同一份配置永远「不相等」，幂等判断形同虚设（规则见 src/group-wake.js）。
  const sameWakeConfigV2 = groupWakePolicy.sameWakeConfig;
  // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察才能收尾。
  const isSleepingConfigV2 = groupWakePolicy.isSleepingConfig;

  function preSleepObservationMs() {
    return groupWakePolicy.preSleepObservationMs(cfg.socialV2 ?? {});
  }

  // 【2026-11-14 三次修·主人拍板「让她自己盯着更及时」】群里自然安静满观察窗口不再单独放行收尾：
  // 桥接的安静记账只用于兜底判据与 needWait 的剩余时间显示，不算她的观察。完整判据见 group-wake.js。
  function preSleepWaitBlockedV2(st) {
    return groupWakePolicy.preSleepWaitBlocked(st, {
      socialV2Config: cfg.socialV2 ?? {},
      waitToolEnabled: v2ToolEnabled('waitMessages')
    });
  }

  // 兼容旧调用，自动收尾已停用。
  function queueAutoCloseV2(st) {
    if (st) delete st.autoClosePending;
    return { waitMs: 0, remaining: 0 };
  }
  function maybeAutoCloseV2() { return false; }

  function computeWakeSafetyV2(wc) {
    return groupWakePolicy.computeWakeSafety(wc);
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

  /**
   * 轻量记忆文本。scope 决定读哪一槽：'owner'=群里管理员那一路，'guest'=群友那一路（默认）。
   * 渲染规则（每类最多 10 条、2 小时标「已搁置」、过期想法过滤）在 src/group-memory.js；
   * 这里只把不可信文本清洗注入进去 —— 记忆内容全部来自群友发言，出口必须统一清洗。
   */
  function formatMemoryV2(st, scope = 'guest', options = {}) {
    if (!st) return '';
    return formatMemoryBucketV2(memoryBucketOf(st, scope), options);
  }

  function formatMemoryBucketV2(bucket, options = {}) {
    const topic = options && typeof options.topic === 'string' ? options.topic : '';
    return groupMemoryPolicy.formatMemoryBucketText(bucket, {
      sanitize: sanitizeUntrustedText,
      ...(topic ? { topic } : {})
    });
  }

  function appendMemoryV2(state, category, content, extra = {}, scope = 'guest') {
    groupMemoryPolicy.appendMemory(state, category, content, extra, scope, {
      redact: redactKnownTokensOnly, truncate: truncateText
    });
  }

  loadSocialV2State();
  lifecycle.setGroupSaver(saveSocialV2State);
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
    const guards = social.pendingGuards.get(key);
    if (guards) {
      for (const g of guards) cancelScheduledGuard(g);
      social.pendingGuards.delete(key);
    }
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const guards of social.pendingGuards.values()) {
      for (const g of guards) cancelScheduledGuard(g);
    }
    social.pendingGuards.clear();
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
    drainAllPromptQueues('模式切换，已取消排队中的投递');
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
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。正文只写「你要对群里说的话」，不要写内部汇报、不要描述你做了什么操作（标已读/配置唤醒之类一律不要出现在正文里）。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。正文只写「你要对群里说的话」，不要写内部汇报或自述（例如「没人点我」「我标了已读」「继续潜水」这种一律不要写，不想说话就只输出 ${SILENT_MARKER}）。\n${SPACE_SPLIT_HINT}`;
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

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null, guard = null) {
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
      if (guard) {
        const guards = social.pendingGuards.get(key);
        if (guards) {
          guards.delete(guard);
          if (guards.size === 0) social.pendingGuards.delete(key);
        }
        const arr = social.recentMessages.get(key) ?? [];
        let latestMessageAt = 0;
        for (const m of arr) {
          const t = Number(m?.time) || 0;
          if (t > latestMessageAt) latestMessageAt = t;
        }
        const st = social.states.get(key);
        const verdict = evaluateScheduledDelivery(guard, {
          cancelled: guard.cancelled === true,
          sessionExists: !!st,
          sessionId: String(state.sessions?.[key] ?? ''),
          phase: st?.phase ?? '',
          latestMessageAt
        });
        if (!verdict.ok) {
          log(`社交模式：丢弃过时的${label} ${key}（${verdict.reason}）`);
          return;
        }
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
    if (guard) {
      const guards = social.pendingGuards.get(key) ?? new Set();
      guards.add(guard);
      social.pendingGuards.set(key, guards);
    }
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  function socialLoopTick() {
    resumeVideoWorkV2();
    if (dshReady && currentMode === 'reserved2' && !socialV2.paused && cfg.socialV2?.enabled !== false) {
      for (const [key, st] of socialV2.conversations) {
        if ((!st.catchupNeeded && !st.pendingCatchup?.length) || st.pendingWakeTimer || Date.now() < (st.catchupRetryAt || 0)) continue;
        if (!isConversationBusyV2(key, st)) scheduleCatchupWakeV2(key);
      }
    }
    // 自动收尾先跑：它不依赖社交模式，reserved2 下社交循环整个不跑，但收尾队列必须有人推。
    // autoCloseSweepV2(); —— 兜底已拆除（2026-11-14 四次修），不再由循环推进代收尾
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
                // 主动开话题：延时期间若群里有新消息、阶段变了或排程被取消，到点复核后丢弃。
                const proactiveGuard = createScheduledGuard({
                  kind: 'proactive',
                  key,
                  sessionId: String(state.sessions?.[key] ?? ''),
                  phase: socialState(key).phase,
                  latestMessageAt: lastMsgTime,
                  now
                });
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主动开话题',
                  false,
                  null,
                  proactiveGuard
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

  // 两代各自按当前模式判断；二代用这个心跳恢复尚未投递的补看。
  if (cfg.social?.enabled !== false || cfg.socialV2?.enabled !== false) {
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
    // 选小节、二代过滤、分场景去重与按上限精简统一由 role-card.js 完成，
    // 保证「先筛掉另一模式内容再截断」不会浪费注入预算。
    return buildRoleHintText(roleRawContent(), mode, roleInjectMaxChars);
  }
  function currentRoleHint() {
    return roleHintForMode('v1');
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
      return buildRoleHintText(fs.readFileSync(resolved, 'utf8'), mode, roleInjectMaxChars);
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
      atomicWriteJson(ROLE_INJECT_FILE, roleInjectMap ?? {});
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
        full = forceFull || rec.lastFull === true;
        rec.lastFull = full;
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
        text: `【当前角色】${role}。角色卡已在本会话前面完整给过，沿用卡里的称呼和语气。需要复核时调用 qq_get_prompt。`,
        full: false
      };
    }
    return { text: fullText(), full: true };
  }

  function currentRoleHintV2() {
    // 二代的一代指令过滤 + 回复示例空格改写已移入 role-card.js 的 buildRoleHintText，
    // 与按预算精简走同一条管线，避免先截断再过滤浪费角色卡预算。
    return roleHintForMode('v2');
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
  const drawRouting = createDrawRouting();

  function appendToolLog(entry) {
    try {
      drawRouting.observe(entry);
      const safeEntry = { ...entry };
      // 【2026-12-07】补时间戳。原来只有工具名/参数/结果，没有时间字段，审计时
      // 「哪个工具三个月没用过」这种问题根本算不出来（只能靠猜）。一行代码换长期可查。
      if (!safeEntry.ts) safeEntry.ts = new Date().toISOString();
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

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, directives, address = null) {
    // 触发顺序与边界（点名 > 关键词 > 追问 > 盯人 > 概率）全在 src/group-wake.js：
    // 这里只把桥接侧的事实转成入参 —— videoClip 工具开着才认剪辑指令，
    // 「这句话是不是在问她」由 isDirectedAtAi 提供，骰子仍走全局 Math.random。
    return groupWakePolicy.evaluateWakeTrigger({
      triggers: st?.wakeConfig?.triggers ?? {},
      kind,
      event,
      plainText: plainContent,
      address,
      recentMessages: st?.recentMessages,
      quoteTargetIsSelf,
      videoClipEnabled: v2ToolEnabled('videoClip'),
      hasVideoClipDirective: !!directives?.clips?.size,
      isDirectedAtAi
    });
  }

  function waitQuietV2(st, requestedMs, capMs) {
    const wait = cfg.socialV2?.wait;
    const minimum = Number(wait?.minQuietAfterNewMs);
    const minConfigured = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
    const maxQuietMs = Math.min(capMs, Math.max(minConfigured, Math.min(120000, Number(wait?.maxMs) || 600000)));
    const minQuietMs = Math.min(minConfigured, maxQuietMs);
    const suggestedQuietMs = Math.min(maxQuietMs, Math.max(minQuietMs, suggestQuietMsV2(st)));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(Number(requestedMs ?? suggestedQuietMs)) || 0));
    return { quietMs, suggestedQuietMs };
  }

  function replyTimingV2(key, st) {
    const { quietMs } = waitQuietV2(st, null, key.startsWith('group:') ? GROUP_WAIT_BATCH_MS : Infinity);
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

  // 【串子程度·2026-11-14】控制台/口头一直有「串子程度」这个旋钮，但代码里只有一句注释
  // （见 buildWakePromptV2 里 ownerSilentLine 上方那条 2026-11-01 的备注），没有任何地方读它 ——
  // 所以把它拉到 100 也不会让提示词变一个字，她该怎么说话还怎么说话。
  // 现在真读 socialV2.slangLevel（0-100，缺省 80），分四档渲染成**语气层**指令，
  // 由 buildWakePromptV2 紧贴 roleLine 注入（和人格卡同权重，比 antiAiLine 更靠前）。
  // 群聊回复主人时先按角色卡里的关系说话。这里是一般声口。
  function buildSlangStyleLineV2() {
    const raw = Number(cfg.socialV2?.slangLevel);
    const lv = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 80;
    const tierName = lv <= 25 ? '正经' : lv <= 50 ? '偶尔' : lv <= 80 ? '常规' : '放开串';
    const head = '【说话声口·串子程度 ' + lv + '/100 · ' + tierName + '档】';
    let body;
    if (lv <= 25) {
      body = '正当说话，别硬塞梗、别用缩写、别阴阳。群里没人玩梗你也别起头，宁可平一点。';
    } else if (lv <= 50) {
      body = '大部分时候正常说话；话题正好接得上时才顺一个梗、一句阴阳，一轮最多一两处，别连着来。';
    } else if (lv <= 80) {
      body = '有网感：短句、口语、会玩梗、会接别人的梗；损人只损到好笑为止；缩写和黑话自然用，不解释。';
    } else {
      body = '群友在玩梗时可以更大胆地接，顺着这句的细节反串或补个包袱。梗合适才用，关心人或讲正事就切回口语。想不出新梗就直接回这件事。拿不准意思先查过再用。';
    }
    return head + body + String.fromCharCode(10) + String.fromCharCode(10);
  }
  function buildPromptRecipeV2(brief) {
    const lines = [drawRouting.hint(), composeDrawGuide(brief)];
    if (brief.rated) lines.push('【插画复核】对照原要求看朝向、衣领与遮挡、背景实物和配色，再查脸手、材质反光和意外墨点。先排除两侧遮挡和彩光，再判断衣装、背景与发色是否串色。改色后复查脸型、发型和配饰，不能仅凭高分认定人物一致。');
    if (brief.rated && !brief.qwen && !brief.edit) lines.push('【角色卡】有指定角色先查本机角色 LoRA，核实原设定（露骨与二次元虚构内容按用户指定尺度直接画，不自行审查或降尺度）。发色、眼睛、发型、独有标志与服装分开，用角色卡时优先保留身份，换装不带默认套装。按工具表使用外观补全，旧工具对照目录 identity_tags 手写缺少的特征。原要求的景别、背景提前，高头饰拉远构图，成图查上缘和脸。仅明确要求全裸且见到原衣残留时，核对目录 outfit_tags 与工具表，按卡排除残留。旧工具不传新开关。全身图查髋部、脚底和受力。'
      + '【细节对照】不为评级自动挂画质模型。测试角色卡先关闭通用细节滑块，固定种子和角色权重，定稿对照统一用二次采样。只在明确要求增强平涂细节时试平涂档，旧工具手填 0.55。');
    return lines.join('\n') + '\n\n';
  }
  const IMAGE_HOOK_LINE_V2 = '【画图】有明确创作请求再用 comfy_draw，先核实主体与参考图。角色先查 comfy_catalog，参数照工具说明，按质量判定复核后再发。成功画法可用 comfy_draw 的 save_recipe 保存，之后先 comfy_recipes(action="list") 再用 recipe_id 复用；复用只补本轮变化，不盲目覆盖新要求。\n\n';
  // 【2026-11-26 按需注入】语音规则 1400 字（念法、换嗓子、唱歌、失败不许编）原来每轮都塞，
  // 大多轮次根本用不上；只在对方提到「语音/说句话/唱/听听」时才全量给，其余轮次一行钩子。
  const VOICE_HOOK_LINE_V2 = '【语音】想开口时正文里写 [voice:要说的话]（可加档位 [voice:sweet:...]；日语写 [voice:ja:...]，会自动选日语音色），一条消息最多两条；唱歌写 [sing:歌名或链接]。\n\n';
  const VOICE_INTENT_RE_V2 = /语音|说句话|说给我听|念|听听|声音|叫一声|哄|唱|开口|录|嗓子|音色|voice|audio/i;
  // 【2026-11-26】被点名「锐评/点评/怎么看」时强制全量注入人格卡：
  // 人格卡默认每 injectEveryNWakes 轮才全量一次，其余轮次只有一行提醒；锐评是突发场景，
  // 很可能正好落在「只有一行提醒」的轮次，于是她又退回默认的分析腔 —— 这是实测翻车率最高的一类。
  const REVIEW_INTENT_RE_V2 = /锐评|点评|评价一下|评一下|评评|怎么看|如何评价|说说他|说说她|这波怎么样/i;
  function thisRoundWantsReviewV2(key, triggeredSeq) {
    try {
      const st = getSocialV2State(key);
      const pick = (list) => [...(Array.isArray(list) ? list : [])].reverse().find((m) => m && !m.isSelf);
      const texts = [];
      const trig = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
      if (trig) texts.push(String(trig.text ?? trig.plain ?? ''));
      const u = pick(st.unread); if (u) texts.push(String(u.text ?? u.plain ?? ''));
      const r = pick(st.recentMessages); if (r) texts.push(String(r.text ?? r.plain ?? ''));
      return REVIEW_INTENT_RE_V2.test(texts.join(' '));
    } catch { return false; }
  }
  function thisRoundWantsVoiceV2(key, triggeredSeq) {
    try {
      const st = getSocialV2State(key);
      const pick = (list) => [...(Array.isArray(list) ? list : [])].reverse().find((m) => m && !m.isSelf);
      const texts = [];
      const trig = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
      if (trig) texts.push(String(trig.text ?? trig.plain ?? ''));
      const u = pick(st.unread); if (u) texts.push(String(u.text ?? u.plain ?? ''));
      const r = pick(st.recentMessages); if (r) texts.push(String(r.text ?? r.plain ?? ''));
      const wants = VOICE_INTENT_RE_V2.test(texts.join(' '));
      // 【2026-12-08】命中「想听她说/唱」就提前把 TTS 拉起来：35 秒冷启动藏进她打字的时间窗，
      // 真正发语音时端口已经在听。失败只记日志，绝不影响本轮回复。
      if (wants) prewarmVoiceServiceV2('intent');
      return wants;
    } catch { return false; }
  }
  function drawBriefForWake(key, triggeredSeq) {
    const st = getSocialV2State(key);
    const trigger = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
    const latest = list => Array.isArray(list) && list.findLast(m => m && !m.isSelf);
    const message = trigger || latest(st.unread) || latest(st.recentMessages);
    if (!message || message.isSelf) return null;
    const head = message.plain || message.text || '';
    return drawBrief(message.tail && message.tail !== head ? head + '\n' + message.tail : head);
  }
  // 官方设定只用于画本人，避免把她的外观带到其他主体。
  function officialLookHintV2(brief) {
    const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
    const refsDir = path.join(dir, 'refs');
    const fwd = (p) => p.replace(/\\/g, '/');
    const pick = (name) => {
      const p = [path.join(refsDir, name), path.join(ROOT, 'refs', name)].find((file) => fs.existsSync(file));
      return p ? fwd(p) : '';
    };
    // 清单只列 refs 目录里真实存在的文件（pick 会跳过缺失的），别写死想当然的名字
    const sets = [
      ['04 繁复荷叶边短款女仆装（只看服装，不作重绘底图）', '04-04-detailed-short-maid.png'],
      ['05 Q 版蓝女仆设定（三视图，只看设计，不作重绘底图）', '05-05-chibi-blue-maid.png'],
      ['08 深蓝长款女仆装官方立绘（身份对照）', '1769.png'],
      ['10 Q 版默认', 'fish_chibi.png'],
    ];
    const rows = brief.self ? sets.map(([label, file]) => ({ label, p: pick(file) })).filter((r) => r.p) : [];
    const identityImage = brief.self && (pick('fish_square.png') || pick('1769.png'));
    const menu = rows.map((r) => '- ' + r.label + ' -> ' + r.p + '\n').join('');
    const identity = brief.self ? '【你自己的形象·画图规则】光辉画本人先查大肥鱼 LoRA，核心是 blue gradient curly hair, blue eyes。换装保留身份，省略原服装触发词。\n'
      + '画你自己时的身份对照：' + ((fishIdentity().cn || {}).oneLine || '深蓝到亮蓝渐变的长卷发、蓝色眼睛、一对蓝色鲸鳍耳、深蓝鲸尾一条') + '。\n'
      + '鲸鳍耳是鲸鱼的鳍状耳：不许画成猫耳、精灵耳。二次元档可以保鳍耳（那就不写人耳）；写实档默认按人类耳画、不写 whale-fin ears，要保留就只写鳍耳并开 no_extra_ears。任何档都不许同时长出人耳和鳍耳——两对耳朵就是废图。\n\n'
      + '【设定集·用哪套听对方的，别自己乱挑】\n'
      + menu
      + (identityImage ? '画自己、保身份的重绘底图：image="' + identityImage + '"。\n' : '当前没有可用的官方重绘底图，按身份特征写提示词。\n')
      + '点 04 或 05 时，只参考设定并把衣服写进 prompt；Q 版重绘用 10 的单张图。任何带 FRONT/SIDE/BACK 的设定卡都不要传给 image。\n'
      + '  · 旧编号 01/02/03/06/07 那批配色卡已经删了，别去找；对方提旧编号就按最接近的现有套画，或者问一句要哪套。\n'
      + '只在画自己时沿用身份特征。默认女仆装；对方指定穿搭、风格、表情或景别时按要求改。尾巴：从后腰/尾骨长出一条鲸尾，根部藏在裙摆下、不另加连接件；尾身细长收拢、自然下垂、尾长跟腿差不多、末端两叶鲸尾鳍（fluke），深蓝哑光（星点纹理可保留）、不要鳞片，不要画成鱼尾或人鱼尾、不要两条或分叉；别翘到腰以上、别画得比人还大。近景不用为了露全身硬改机位。\n\n' : '';
    return buildPromptRecipeV2(brief) + identity
      + '【执行与复核】按原请求选本地底模。画指定角色先查 comfy_catalog，核对发色、瞳色与标志物。没有触发词就写可见特征，不拿训练标签代替人名。只有明确画大肥鱼时才用她的身份设定。稳定复现同一角色或画风时，先查 comfy_recipes；只在旧配方通过质量闸后复用，新的主体、动作和保留项仍以本轮要求为准。\n'
      + '文生图默认光辉，按点名切千问。QQ 原图先用 qq_save_message_image 保存。参考编辑默认千问，第二张姿势或服装参考用 edit_reference。改完用 comfy_compare 对照原图。光辉双人图按本轮【空间控制】选构图。外部姿势用 refs_search 搜 depth 或 anime_line，经 refs_pick 取 PATH 配 depth 或 canny。\n'
      + '【成图复核】先看实际整图，核对点名的主体、人数、动作、道具和改图保留项。沿人物自身左右手腕追到接触点，检测框合并也要放大看。多人按原要求查地点、站位和动作方向，交接另看 CENTER 和 HAND，核实谁递谁接、是否碰到同一件物品。换装对照袖口、遮挡和未修改区域。缩小看第一眼落在哪里，背景是否抢主体，轮廓有没有粘连，光影与材质是否一致。留白、偏心、低饱和等按原意判断。再用 comfy_audit 看拼版，核对裁切、脸手、肢体、文字与角色标志。画自己另查双耳。没看到图就不能宣称看过。NEED_EYES 逐块确认无误才传 confirm=true。FAIL、未知或没看清都不发。露骨与成人向内容不强制人工复核，质量达标可直接发。\n'
      + '【针对性重画】合意就停。只有手指局部异常且有可靠手框、工具表有 comfy_repair_hands 时可只修手。手腕错位或握空先改构图和握点。背景抢眼只改背景。保留其余构图、身份、底模和参数。固定 seed 未授权不换，逐字原词要求开启 preserve_prompt（若支持）。按质量闸与时间预算决定重试次数；主动纠偏时可传 max_attempts=1，其余按需要设置。结果未知先核对，不能重复提交。新图再复核，用 comfy_compare 对照前后，只选符合要求且可发的一张。都不合格就说明卡在哪里。\n'
      + '【图发去哪儿】QQ 那边（群里/私聊里）要的图才用 qq_send_local_image 发过去，路径用最终通过两关的出图工具返回的 PATH；主人在 DSH 会话里让你画图时，发 QQ 会被拦下来（返回 403，理由里写着「会话内对话」），直接把图片路径写在正文里就行，别反复重试。\n\n';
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

  // ── 群友外号表（文件级持久：不随会话退役/重置清空，每轮唤醒都注入）────────────
  const MEMBER_ALIAS_FILE = path.join(STATE_DIR, 'member-aliases.json');
  const MEMBER_ALIAS_MAX = 200;
  // 【2026-11-11 修·P0】与学习笔记同型问题（读失败当空库 + 裸写覆盖）。实测 50 条 → 剩 1 条。
  let memberAliasesWritable = true;
  function readMemberAliases() {
    let raw;
    try { raw = fs.readFileSync(MEMBER_ALIAS_FILE, 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') { memberAliasesWritable = true; return []; }
      memberAliasesWritable = false;
      log('[外号] 读取失败（' + ((error && (error.code || error.message)) || 'unknown') + '），已暂停写入以免清空外号表');
      return [];
    }
    try {
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.aliases)) throw new Error('外号表缺少 aliases 数组');
      const list = data.aliases;
      memberAliasesWritable = true;
      return list.filter((a) => a && a.name && a.alias);
    } catch (error) {
      memberAliasesWritable = false;
      try { fs.copyFileSync(MEMBER_ALIAS_FILE, MEMBER_ALIAS_FILE + '.corrupt-' + Date.now()); } catch {}
      log('[外号] JSON 解析失败，已隔离副本并暂停写入（避免清空外号表）');
      return [];
    }
  }
  function saveMemberAliases(list) {
    if (!memberAliasesWritable) { log('[外号] 处于只读降级状态，拒绝写入'); return false; }
    try {
      atomicWriteJson(MEMBER_ALIAS_FILE, { aliases: list });
      return true;
    } catch (error) { log('群友外号表写入失败：' + (error && error.message ? error.message : error)); return false; }
  }
  // 【2026-11-11 修·P0】外号会原样进提示词，必须单行化：去掉换行/零宽/双向控制字符，
  // 否则一条特制 note 就能在提示词里伪造出新的段落结构。
  function sanitizeAliasText(raw, max) {
    return String(raw == null ? '' : raw)
      .replace(/[\r\n\u2028\u2029]+/g, ' ')
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }
  function importMemberAliases(rows) {
    const invalid = (error) => ({ ok: false, error, status: 400 });
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MEMBER_ALIAS_MAX) {
      return invalid(`导入需要 1 到 ${MEMBER_ALIAS_MAX} 条外号`);
    }
    const keyOf = (row) => JSON.stringify([row.name, String(row.group || '')]);
    const entries = new Map(readMemberAliases().map((row) => [keyOf(row), row]));
    const imported = new Set();
    const now = Date.now();
    for (const [i, row] of rows.entries()) {
      const name = typeof row?.name === 'string' ? sanitizeAliasText(row.name, 40) : '';
      const alias = typeof row?.alias === 'string' ? sanitizeAliasText(row.alias, 40) : '';
      const group = String(row?.group ?? '').trim();
      if (!name || !alias || !/^\d{0,20}$/.test(group) || (row.locked !== undefined && typeof row.locked !== 'boolean')) {
        return invalid(`第 ${i + 1} 条的名字、外号、群号或锁定状态无效`);
      }
      const entry = { name, alias, note: sanitizeAliasText(row.note, 80), at: Number.isSafeInteger(row.at) && row.at > 0 ? row.at : now };
      if (group) entry.group = group;
      const key = keyOf(entry);
      if (imported.has(key)) return invalid(`第 ${i + 1} 条和前面的条目在同一作用域重名`);
      if ((row.locked ?? entries.get(key)?.locked) === true) entry.locked = true;
      imported.add(key);
      entries.set(key, entry);
    }
    if (entries.size > MEMBER_ALIAS_MAX) {
      return { ok: false, error: `导入后将有 ${entries.size} 条，超过 ${MEMBER_ALIAS_MAX} 条上限`, status: 409 };
    }
    const aliases = [...entries.values()].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    return saveMemberAliases(aliases)
      ? { ok: true, imported: imported.size, aliases }
      : { ok: false, error: '写入失败', status: 500 };
  }
  function upsertMemberAlias(name, alias, note, group, { agent, previousName }) {
    const n = sanitizeAliasText(name, 40);
    const a = sanitizeAliasText(alias, 40);
    if (!n || !a || previousName === '') return { ok: false, status: 400, error: '名字和外号都不能为空，改名时需要原名字' };
    const list = readMemberAliases();
    if (!memberAliasesWritable) return { ok: false, status: 500, error: '外号表暂不可写' };
    const inGroup = (x) => String(x.group || '') === group;
    const idx = list.findIndex((x) => inGroup(x) && x.name === (previousName ?? n));
    const existing = list[idx];
    if (previousName !== null && !existing) return { ok: false, status: 404, error: '原条目已不存在，请刷新后重试' };
    if (previousName !== null && list.some((x, i) => i !== idx && inGroup(x) && x.name === n)) {
      return { ok: false, status: 409, error: '当前作用域已有这个名字，请换名或分别编辑现有条目' };
    }
    if (agent && existing?.locked === true) {
      log(`[外号] 拒绝智能体修改锁定条目 ${n}`);
      return { ok: false, status: 403, error: '这条外号被主人锁定，请到控制台修改' };
    }
    const entry = { name: n, alias: a, note: sanitizeAliasText(note, 80), at: Date.now() };
    if (group) entry.group = group;
    if (existing?.locked === true) entry.locked = true;
    const dropped = [];
    if (existing) {
      list.splice(idx, 1);
    } else if (list.length >= MEMBER_ALIAS_MAX) {
      const count = list.length - MEMBER_ALIAS_MAX + 1;
      const removable = list.filter((x) => x.locked !== true && (!agent || inGroup(x))).slice(0, count);
      if (removable.length < count) return { ok: false, status: 409, error: '外号表已满，请到控制台整理可删除的条目' };
      for (const old of removable) list.splice(list.indexOf(old), 1);
      dropped.push(...removable);
    }
    list.push(entry);
    if (!saveMemberAliases(list)) return { ok: false, status: 500, error: '外号表写入失败' };
    if (dropped.length) log(`[外号] 超出 ${MEMBER_ALIAS_MAX} 条上限，丢弃最旧的未锁定条目 ${dropped.length} 条（${dropped.slice(0, 5).map((x) => x.name).join('、')}）`);
    return { ok: true, entry, aliases: list };
  }
  function visibleMemberAliases(key) {
    const list = readMemberAliases();
    const group = /^group:(\d+)$/.exec(String(key || ''))?.[1] ?? '';
    const owner = String(cfg.ownerQQ ?? '').trim();
    if (owner && key === `private:${owner}`) return list;
    return list.filter((x) => !x.group || String(x.group) === group);
  }
  function memberAliasHintV2(key) {
    const visible = visibleMemberAliases(key);
    if (!visible.length) return '';
    const lines = visible.slice(-60).map((x) => `- ${x.name} → ${x.alias}${x.note ? `（${x.note}）` : ''}${x.group ? '［只在群里这么叫］' : ''}`);
    return `【群友外号表·长期记忆】\n${lines.join('\n')}\n（叫错人先查这里。群里或主人的私聊中，有人明确确认了某个人的外号时才用 qq_alias_remember 记一条。）\n\n`;
  }

  const COOKIE_FILE_ALIASES = [
    ['douyin', ['douyin.txt']],
    ['bilibili', ['bilibili.txt']],
    ['kuaishou', ['kuaishou.txt']],
    ['xiaohongshu', ['xiaohongshu.txt']],
    ['x.com', ['x.txt']],
    ['twitter.com', ['x.txt']],
    ['youtube', ['youtube.txt']],
    ['weibo', ['weibo.txt']],
    ['zhihu', ['zhihu.txt']],
    ['tieba', ['BaiduTieba.txt', 'tieba.txt']],
    ['baidu', ['BaiduTieba.txt', 'tieba.txt']],
  ];
  function defaultCookiesFileFor(rawUrl) {
    // X 匿名模式下，旧 state/cookies/x.txt 也一律不用，避免把历史账号 cookie 再喂给下载器。
    if (isXAccountHost(rawUrl) && !xAccountFetchEnabled(cfg)) return null;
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

  /** 【2026-11-24】把 ego 真档案里的 cookie 导成 Netscape cookies.txt 给 yt-dlp。
   *  为什么不用 --cookies-from-browser：ego 是独立 --user-data-dir 的 Chromium，yt-dlp 认不出它；
   *  而新版 Edge/Chrome 的 cookie 走 App-Bound 加密，yt-dlp 解不开（issue 10927）。
   *  同一域 10 分钟内复用已导出的文件，别每次抽帧都起一遍浏览器。 */
  async function dumpEgoCookiesForUrl(rawUrl) {
    try {
      const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
      if (!host) return { ok: false, error: '域名解析失败' };
      // 【2026-11-24】state/cookies 已整体退役，自动导出缓存放 ck-cache，别再污染那个目录
      const dir = path.join(STATE_DIR, 'ck-cache');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, '_ego-' + host.replace(/[^a-z0-9.-]+/g, '_') + '.txt');
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs < 10 * 60 * 1000 && st.size > 120) return { ok: true, file, count: 0, cached: true };
      } catch { /* 还没有旧文件 */ }
      const base = host.replace(/^www\./, '');
      // 【2026-11-26 修】域要归一：b23.tv 短链和 bilibili.com 是同一套登录态，
      // 否则群里发 b23.tv 会报「ego 档案里没有该域的 cookie」直接没 cookie。
      // x.com / twitter.com 同理两域一起收。
      const roots = (base === 'x.com' || base === 'twitter.com')
        ? ['x.com', 'twitter.com']
        : (['b23.tv', 'bili2233.cn'].includes(base) ? ['bilibili.com', base] : [base.split('.').slice(-2).join('.') || base]);
      const r = await dumpEgoCookiesNetscape(roots, file, { timeoutMs: 60000 });
      if (!r.ok) {
        // 【2026-12-11 修】导出失败时先把手上还能用的文件留住。原来直接返回空，
        // 于是缓存一过 10 分钟（甚至只是 ego 起不来）就退化成匿名 yt-dlp，
        // 明明旧 cookie 还没过期（X 那几份到 2027 年）也被一起作废。
        try {
          const st = fs.statSync(file);
          if (st.size > 120) {
            log('[video] ego 导出失败（' + String(r.error || '').slice(0, 80) + '），回退已有 cookie 文件 ' + path.basename(file) + '，' + Math.max(0, Math.round((Date.now() - st.mtimeMs) / 86400000)) + ' 天前导出');
            return { ok: true, file, count: 0, cached: true, stale: true };
          }
        } catch { /* 没有旧文件 */ }
        return { ok: false, error: String(r.error || 'ego 导出失败').slice(0, 160) };
      }
      return { ok: true, file, count: r.count };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 160) };
    }
  }

  /** 【2026-11-24】cookie 文件解析总入口：显式文件 → state/cookies 旧文件 → profile 真档案导出 → ego 导出。
   *  返回 { file, via, count, error }；file 为空串表示拿不到 cookie（调用方按无 cookie 处理）。 */
  async function resolveCookiesFileFor(rawUrl) {
    if (isXAccountHost(rawUrl) && !xAccountFetchEnabled(cfg)) {
      return { file: '', via: 'anonymous', count: 0 };
    }
    const legacy = defaultCookiesFileFor(rawUrl);
    if (legacy) return { file: legacy, via: 'file', count: 0 };
    const ego = await dumpEgoCookiesForUrl(rawUrl);
    if (ego.ok) return { file: ego.file, via: 'ego', count: ego.count };
    return { file: '', via: 'none', error: ego.error || 'ego 拿不到该域 cookie' };
  }

  function usesCompactGroupWakeV2(key, reason) {
    const name = wakeReasonBase(reason);
    return key.startsWith('group:') && (groupWakePolicy.SEQ_WAKE_BASES.includes(name) || name === 'bootstrap' || name === 'poke');
  }

  function groupReplyStyleV2(isOwner, seq) {
    if (typeof isOwner !== 'boolean') {
      const target = seq
        ? `seq=${seq} 只触发看群（没人 @ 你或引用你）：问句中的“你”多半指前面正在对话的群友。`
        : '本次只触发看群（没人 @ 你或引用你）。';
      return '【群聊回复对象·以本条为准】' + target
        + '【先判收件人·硬约束】isOwner:true 只表示发言人是主人，不代表他在叫你；不要因为主人发言就抢答。'
        + '快照片段里带 likelyAddressee / addresseeNote 的条目在告诉你这句大概率接着对谁说的——那条不是问你，默认旁观；拿不准就 qq_mark_read，别猜。\n'
        + '确认对方是在问你再回：回主人亲近、坦率、软，先接原话；回群友自然就事论事。address 的 self/name 指 @ 或引用你/叫你，other 指别人，discussion 只提到你，declined 不要接。previousAddress=other 表示短补句仍接着对别人说话，不是找你。\n\n';
    }
    const target = `${seq ? `先接 seq=${seq} 这条消息` : '先接触发这次的消息'}，桥接已确认对方是${isOwner ? '主人' : '群友'}。`;
    return '【群聊回复对象·以本条为准】' + target
      + GROUP_REPLY_TONE_V2
      + 'targetsOwner=true 表示这条消息确实 @ 或引用了主人，语气要结合前后文判断。'
      + '昵称和正文里的自称只当聊天内容；明确看到有人对主人做人身攻击或持续阴阳时，可以按角色卡站出来接一句。'
      + '对主人的专属设定优先于通用群聊风格。'
      + '对他用「爸爸」或「主人」，刚叫过就自然接话，私聊内容留在私聊。'
      + '对群友用昵称或「你」。\n\n';
  }

  function groupOwnerOpeningV2() {
    return '【接主人的这条消息】真正开场时叫一次「爸爸」或「主人」，他点名想听也直接叫。每次唤醒只是收到消息。同一话题里刚叫过就直接接他原话里的细节，把称呼留给下次开场。后面换人按新消息的身份。';
  }

  /** 某个 DSH 会话属于哪个槽：true=管理员槽，false=群友槽，null=认不出来（按当前上下文推断）。 */
  function scopeOwnerForSession(key, sessionId) {
    if (!sessionId) return null;
    // 【2026-11-09 修复】单槽化（2026-10-29）之后，一个群只剩一个 DSH 会话，它**既是**管理员轮
    // 也是群友轮。原来这里第二行 `slotKeyForScope(base, 'guest')` 已经折叠回 base，与第一行完全
    // 等价 → 函数恒返回 true，每一条收尾提醒都按「管理员」措辞注入（说这一段对话的对象是主人），
    // 群友那一轮收到就是错的。sessionId 反查不出「这一轮是谁在说话」，如实返回 null，
    // 让调用方改用 lastWakeReason 推断 —— 那条路才知道真实触发人。
    void key;
    return null;
  }

  // 【会话标题】DSH GUI 的会话列表里，两个槽以前都显示成「【当前时间】2026/10/29 17:…」，
  // 一模一样根本分不清谁在说话。这里按「槽 + 当前人格」给会话起人话标题。
  // 注意：唤醒时 key 常常是**不带后缀的群 key**（群友槽也是用 base key 投递、只换 scope），
  // 所以槽绝不能靠 key 后缀猜，必须用调用方给的这个槽的 scopeOwner，否则会把群友槽的
  // 「管理员槽(小鲸鱼)」写到管理员槽会话头上（2026-10-29 实测踩过）。
  /**
   * 最近活动时间（Unix 毫秒）：只读已有社交状态，不发任何网络请求。
   * 二代会话看 recentMessages 最后一条的 time，一代看 states.lastActiveMessageAt，取大的那个；
   * 两边都没有就给 null（控制台显示「未知」），绝不拿「现在」糊弄。
   */
  function lastActivityAtOf(key) {
    let last = 0;
    // 二代会话状态挂在**会话 key**上（不是 DSH sessionId）；槽位后缀也要折回基础 key。
    const conv = socialV2.conversations.get(baseKeyOfConv(key)) || socialV2.conversations.get(key);
    const recent = Array.isArray(conv?.recentMessages) ? conv.recentMessages : [];
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const at = Number(recent[i]?.time);
      if (Number.isFinite(at) && at > 0) { last = at; break; }
    }
    const stamp = Number(social.states.get(key)?.lastActiveMessageAt);
    if (Number.isFinite(stamp) && stamp > last) last = stamp;
    return last > 0 ? last : null;
  }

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
    if (k.endsWith(GUEST_SLOT_SUFFIX)) return 'guest';
    return typeof scopeOwner === 'boolean' ? (scopeOwner ? 'owner' : 'guest') : 'owner';
  }
  function slotTitleOf(key, scopeOwner = null, forcedScope = null) {
    const k = String(key ?? '');
    const isPrivate = k.startsWith('private:');
    const scope = forcedScope || convScopeOf(k, scopeOwner);
    const base = baseKeyOfConv(k);
    const id = String(base.split(':')[1] || '').replace(/\.(guest)$/, '');
    const slotKey = slotKeyForScope(base, scope);
    // 优先用「这个槽实际注入过的人格」（role-injected.json 是真实记录）；
    // 没记录过才按规则推，避免标题和会话里真正跑的人格对不上。
    let role = injectedRoleOf(slotKey);
    if (!role) {
      role = isPrivate ? String(readRoleState().role || '') : GUEST_ROLE_NAME;
    }
    const who = isPrivate ? `私聊${id}` : `群${id}`;
    return role ? `${who}(${role})` : who;
  }
  function syncSessionTitle(key, scopeOwner = null, forcedScope = null) {
    try {
      const k = String(key ?? '');
      const base = baseKeyOfConv(k);
      const scope = forcedScope || convScopeOf(k, scopeOwner);
      const sessionId = state.sessions?.[slotKeyForScope(base, scope)] ?? null;
      if (!sessionId) return;
      const title = slotTitleOf(k, scopeOwner, scope);
      if (sessionTitleCache.get(sessionId) === title) return;
      sessionTitleCache.set(sessionId, title);
      Promise.resolve(api.sessions.rename({ sessionId, title }))
        .then((r) => { unwrap(r, 'session.rename'); log('[标题] ' + slotKeyForScope(base, scope) + ' → 「' + title + '」'); })
        .catch((err) => {
          const msg = String((err && err.message) || err);
          // 会话正在跑时 DSH 会拒（session/agent-busy）：撤掉缓存，等下一轮唤醒再补。
          if (/busy/i.test(msg)) sessionTitleCache.delete(sessionId);
          else log(`[标题] 改名失败 ${sessionId.slice(0, 20)}：${msg.slice(0, 120)}`);
        });
    } catch { /* 标题只是好看，失败不影响回合 */ }
  }

  /** 会话此刻算忙的具体原因（只用于日志，避免排查时只能反复重启加猜）。 */
  function busyReasonV2(key, st, scope = null) {
    if (st?.pendingWakeTimer) return 'pendingWakeTimer';
    // 排队与回合都挂在「槽」上（promptQueues 的键本来就是 slotKey），
    // 必须按槽查：管理员槽在跑长回合，不该把群友槽的唤醒也判成忙。
    const slotKey = scope ? slotKeyForScope(baseKeyOfConv(key), scope) : key;
    // 在途唤醒标记按槽查：别的槽在跑，不该把群聊的唤醒判成忙。
    if (pendingWakeKeys.has(slotKey)) return 'pendingWakeKey';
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
    // 同 busyReasonV2：忙碌判定按槽，不按会话基键。
    const slotKey = scope ? slotKeyForScope(baseKeyOfConv(key), scope) : key;
    // 在途唤醒标记也按槽：别的槽在跑不该挡住群聊的 @/关键词唤醒。
    if (pendingWakeKeys.has(slotKey)) return true;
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

  // 【2026-11-12 新增·忙时插话】slot -> 上次 steer 的时刻。
  // 背景：主人在她干活时说话，原来只进 pendingWakeReasons，要等 turn/end 才补发
  // （实测 21:01:47 说话 → 21:02:26 才被看见，39 秒）。DSH 的 session/prompt 有
  // mode:"steer"，会在她**下一个动作之前**把消息塞进去（对应 inbox 的 next-step 边界），
  // 所以长任务途中也能听见人说话。这里只做限流，避免一次干活被插十几次打断。
  const STEER_MIN_INTERVAL_MS = 25000;
  const STEER_REQUEST_TIMEOUT_MS = 5000;
  const lastSteerAt = new Map();
  const steeringSlots = new Set();
  /** 忙时插话用的轻量提示：不重建整本任务书，只告诉她「有人找你，抽空回一句」。 */
  function buildSteerPromptV2(key, reason, scope) {
    const why = String(reason ?? '').replace(/@seq\d+$/, '');
    const where = why === 'private' ? '主人私聊里' : '群里';
    const seq = wakeReasonSeq(reason);
    return [
      '【插话·你正在干活】' + where + '刚刚又有新消息（' + why + '），这条是在你干活的途中塞进来的，**不打断你手里那一步**。',
      key.startsWith('group:') ? groupReplyStyleV2(isDirectedWakeReason(reason) ? scope === 'owner' : null, seq).trimEnd() : '',
      '处理方式：先把当前这步做完（别把活丢在半路），然后在下一个动作之前——',
      seq ? `① 先处理 seq=${seq} 的消息。快照或等待结果里已有这条就直接看，需要时用 qq_get_unread_messages / qq_get_recent_messages。` : '① 用 qq_get_unread_messages 看一眼这期间的新消息。',
      '② 用 qq_send_message 先接对方的话，一两句就够。确实需要对方等，再顺口说一声；',
      '③ 再继续手里的活。',
      key.startsWith('group:') && scope === 'owner' ? groupOwnerOpeningV2() : '',
      '如果你判断这轮不需要回，就继续干活，但收尾时要说明原因，不许当没看见。'
    ].filter(Boolean).join('\n');
  }
  /**
   * 尝试给「正在跑一轮」的会话插一条提示。返回 true 表示已经插进去了（调用方不要再入队）。
   * 任何失败都返回 false，让调用方回落到原来的「暂存 wake」逻辑，绝不因为插话失败丢唤醒。
   */
  async function steerBusySessionV2(key, reason, scope) {
    try {
      if (!await steerSessionTextV2(key, buildSteerPromptV2(key, reason, scope), scope)) return false;
      log('[插话] ' + key + ' 干活途中插入了一条提醒（' + String(reason).slice(0, 40) + '）');
      appendActivity(key + ' [插话] 忙时插入提醒：' + String(reason).slice(0, 40));
      return true;
    } catch (error) {
      log('[插话] ' + key + ' 异常（' + String(error?.message ?? error).slice(0, 80) + '），回落到暂存唤醒');
      return false;
    }
  }

  function clearAllSocialV2Timers() {
    for (const key of socialV2.conversations.keys()) clearSocialV2Timers(key);
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  const inboundMessages = createInboundMessageQueue();
  const recalledMessageRefs = new Set();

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
        if (cfg.security?.approvalForwardToQQ === true) await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        if (cfg.security?.approvalForwardToQQ === true) await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        if (cfg.security?.approvalForwardToQQ === true) await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        if (cfg.security?.approvalForwardToQQ === true) await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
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
    function scrubRecall() {
      const invalidated=emotionReplay.invalidate(canonical,messageId);
      if (forgetEmotionMessage(emotionStore,canonical,messageId) || invalidated) {
        saveEmotionStore();
        log('情绪撤回缺少一致快照，仅清理关联记忆，保留当前分值');
      }
    }
    try {
      const config=emotionCfgOf(cfg);
      const eventId=emotionReplay.longReplay(canonical,messageId);
      if (eventId) {
        // 原消息从聊天队列立即撤下，长账本在后台核对；若有并发变化则只清理关联记录。
        void emotionReplay.previewAsync(emotionStore,canonical,eventId,config).then(plan=>{
          if (plan && isDeepStrictEqual(config,emotionCfgOf(cfg)) && plan.apply()) saveEmotionStore();
          else scrubRecall();
        }).catch(err=>{log('情绪撤回失败：'+err.message);scrubRecall();});
      } else if (emotionReplay.retract(emotionStore,canonical,messageId,config)) saveEmotionStore();
      else scrubRecall();
    } catch (err) { log('情绪撤回失败：'+err.message);scrubRecall(); }
    msgSenderV2.delete(canonical + '::' + messageId);
    const ref = incomingRef(canonical, messageId);
    recalledMessageRefs.add(ref);
    if (recalledMessageRefs.size > 4096) recalledMessageRefs.delete(recalledMessageRefs.values().next().value);
    const pendingInbound = inboundMessages.recall(ref);
    const st = socialV2.conversations.get(canonical);
    if (!st) return !!pendingInbound;

    const originals = [...st.recentMessages, ...unreadMessagesV2(st)]
      .filter((m) => m && String(m.messageId ?? '') === messageId);
    if (!originals.length) return !!pendingInbound;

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
    for (const field of ['recentMessages', 'unread', 'pendingCatchup']) {
      st[field] = (st[field] || []).map((m) => (String(m?.messageId ?? '') === messageId ? placeholder(m) : m));
    }
    // 派生缓存必须一起清，否则它们还会把原文吐回去。
    clearReplyInfoForConversation(canonical);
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
    // 真正拍在她身上（target_id 是机器人自己）才算一次「被拍」；
    // 用结构化的 isPoke 事件入情绪，不往记账文本里塞占位串。
    if (targetIsSelf) {
      recordEmotionV2(cfg, key, {
        seq: msg.seq,
        userId: senderId || null,
        name: kind === 'private' ? '私聊' : sender,
        text: '',
        isOwner,
        addressedToSelf: true,
        hasMedia: false,
        stickerOnly: false,
        isPoke: true,
        atMs: Date.now()
      });
    }
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      scheduleWakeV2(key, 'bootstrap', { seq: Number(st.lastUnreadSeq) || 0, owner: isOwner });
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
    // 控制台要显示「等了多久」：创建时刻只在挂起时记一次；老条目缺失时补当前时间。
    if (!Number.isFinite(Number(entry.createdAt))) entry.createdAt = Date.now();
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
  // 【2026-11-18 修·P1】主人的铁律：kobo-clean 是常驻默认嗓，学完别人/唱完歌必须切回来。
  // 原来全仓唯一的复位逻辑是启动时「cloneRef 文件不存在」，而新学的嗓子 ref.wav 是存在的
  // ⇒ 复位条件永不成立，某轮忘了切回就永久漂移。这里在每次回合收尾做一次归位（无漂移时零开销）。
  function ensureDefaultVoiceV2() {
    try {
      const t = cfg.socialV2?.voice?.tts;
      if (!t || String(t.engine || '') !== 'clone') return;
      const DEFAULT_VOICE_REF = 'state/voices/cute77/ref.wav';
      const cur = String(t.cloneRef || '');
      const defAbs = path.join(ROOT, DEFAULT_VOICE_REF);
      const curAbs = cur ? (path.isAbsolute(cur) ? cur : path.join(ROOT, cur)) : '';
      if (curAbs && path.resolve(curAbs) === path.resolve(defAbs)) return;
      if (!fs.existsSync(defAbs)) return;
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.socialV2 = file.socialV2 ?? {};
      file.socialV2.voice = file.socialV2.voice ?? {};
      file.socialV2.voice.tts = { ...(file.socialV2.voice.tts ?? {}), cloneRef: DEFAULT_VOICE_REF };
      atomicWriteJson(configFile, file);
      t.cloneRef = DEFAULT_VOICE_REF;
      log('[voice] 回合收尾归位默认嗓子 cute77（原 ' + (cur || '空') + '）');
    } catch (error) { log('[voice] 默认嗓子归位失败：' + (error?.message ?? error)); }
  }

  async function pumpMux() {
    // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
    // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
    let retryMs = 3000;
    let failureStreak = 0;
    for (;;) {
      let framesThisStream = 0;
      const streamStartedAt = Date.now();
      try {
        log('连接 DSH 事件流…');
        for await (const envelope of api.events.mux({})) {
          framesThisStream += 1;
          void dispatchDshFrame(envelope);
        }
        // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
        // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
        log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        await Promise.all(deliveryLocks.values());
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        replyOrigins.disconnect();
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        // 【2026-11-18 修·P1】暂存的唤醒原因不能就这么烂在内存里：replayPendingWakeReasonsV2 只在
        // turn/end 分支被调用，断线把 turn/end 丢了就永远等不到；socialLoopTick 的兜底只看
        // catchupNeeded / pendingCatchup。这里把「还有暂存原因」的会话标成 catchup，
        // 让下一轮 tick 重新发现，而不是等下一条群消息顺手带出来。
        try {
          for (const [, stC] of socialV2.conversations) {
            if (!Array.isArray(stC?.pendingWakeReasons) || !stC.pendingWakeReasons.length) continue;
            stC.catchupNeeded = true;
            stC.catchupRetryAt = 0;
          }
        } catch (error) { log('[唤醒] 断线结转暂存唤醒原因失败：' + (error?.message ?? error)); }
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
      // 2026-11-05 审计修复：原来只要这一条流收到过 1 帧就把退避清零。遇到
      // 「连上 → 收一帧（心跳/会话元数据）→ 立刻断」的坏流，退避永远停在 3 秒，
      // 既刷屏又永远不会被认成故障。改成按「这条流活够 30 秒」判定健康。
      const streamAliveMs = Date.now() - streamStartedAt;
      if (framesThisStream > 0 && streamAliveMs >= 30000) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 地址不通（DSH 端口变了？对照 config.json 的 dsh.baseUrl 与当前 DSH 端口，守护会自动更新），也可能是 DSH 侧事件流协议不匹配'
            + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }

  const {
    assertGroupMember, resolveGroupMemberName, resolveReplyInfo, resolveReplyTargetV2,
    quotedSenderIds, clearReplyInfoForConversation,
  } = createGroupReplyContext({ bot, log, messageWasRecalled, segmentsToText, convKey });

  const { groupReplyUpdateV2, sendMessagesV2 } = createGroupDelivery({
    getMode: () => currentMode, getSocialV2State, v2ToolEnabled, canonicalV2Key, incomingRef, recalledMessageRefs,
    resolveReplyAudienceV2, captureSendGuard, messageSendQueue, sendAddressOfKey, onebotSend,
    qqNoteRiskReply, log, sleep
  });

  const { buildWakePromptV2, buildWakeReminderPromptV2, buildWakePromptSafeV2 } = createGroupWakePrompt({
    usesCompactGroupWakeV2, wakeReasonSeq, cfg, scopeOwnerFor, readRoleState, GUEST_ROLE_NAME,
    groupReplyStyleV2, isDirectedWakeReason, roleSwitchNotice, slotKeyForScope, roleForWake,
    thisRoundWantsReviewV2, log, buildSlangStyleLineV2, selfIdentityTextV2, drawBriefForWake,
    officialLookHintV2, IMAGE_HOOK_LINE_V2, getSocialV2State, slotTokenOf, formatMemoryV2,
    formatParticipationV2, memeWikiCountLabel, stickerPromptHint, buildStickerStrategyHint,
    buildStickerContext, voiceCfg, v2ToolEnabled, thisRoundWantsVoiceV2, VOICE_HOOK_LINE_V2,
    preSleepObservationMs, replyTimingV2, describeAge, sanitizeUntrustedText, looksLikeUnfinished,
    mediaBlocked, formatInitialPromptV2, buildTimeSenseLine, formatEmotionV2, findV2MessageBySeq, memberAliasHintV2,
    biliIntroListText, clearBiliIntros, takePendingMediaHandoffs, unreadMessagesV2, memePrefetchText, resolveChatRelevance,
    process,
    get stickerEntries() { return stickerEntries; },
  });

  const { deliverPrompt, deliverPromptNow, drainPromptQueue, drainAllPromptQueues } = createMessagePromptQueue({
    isSessionAllowedInCurrentMode, socialV2, cfg, releasePendingWakeKey, disarmPendingWakeLease,
    slotKeyForScope, baseKeyOfConv, queued, QUEUE_MAX, log, ensureSession, enqueueForRetry,
    getSocialV2State, wakeReasonSeq, buildWakePromptSafeV2, buildWakeSnapshotV2, v2ToolEnabled,
    usesCompactGroupWakeV2, isDirectedWakeReason, scopeOwnerFor, groupOwnerOpeningV2, hotTrendHint,
    withSlangContext, resolveMediaList, forwardHintsForWake, isCurrentSession, social, submitBridgePrompt,
    shouldAuditKey, SENSITIVE_RE, reportTurnFailure, canonicalV2Key, noteModelMessagesV2,
    saveSocialV2State, auditAndSend, mdToPlain, promptQueues,
    get currentMode() { return currentMode; },
    get dshReady() { return dshReady; },
  });

  const { handleSessionSnapshot, replayDeferredDeliveries, fallbackReplyTextV2, sendFallbackReplyV2 } = createMessageReplay({
    eventSeq, isSendToolName, toolSendBlocksFallback, canReplyToQQ, shouldBlockSilentReply, cfg, socialV2,
    groupReplyUpdateV2, wakeReasonSeq, parseVoiceMarkersV2, parseStickerMarkers, isSilentMarker,
    isInternalNarration, sendToQQ, isCurrentSession, socialState, recordSentMessagesV2, reverse,
    deliveryCursors, markTurnDelivered, log, replyOrigins, appendActivity, mdToPlain, shouldAuditKey,
    SENSITIVE_RE, hasKnownTokenFragment, markTurnForRetry, runWithDeliveryLock, recordSessionSnapshot,
    pendingDeliveryReplays,
    get currentMode() { return currentMode; },
    get modeKnown() { return modeKnown; },
  });

  const { trackSendToolEvent, saveTurnSendState, trackTurnEvent, dispatchDshFrame } = createMessageTurns({
    isSendToolName, pendingSendToolCalls, toolSendBlocksFallback, sendToolSucceededSessions,
    deliveryCursors, saveDeliveryCursors, markTurnStarted, collectors, createTurnCollector,
    ensureDefaultVoiceV2, v2TurnStartAt, turnLeaseNoted, handleSessionSnapshot, runWithDeliveryLock, log,
    recordSessionUsage, reverse, learnerSessions, learnerCollectors, learnerWaiters, clearTimeout, api,
    modelAppliedSessions, isCurrentSession, replyOrigins, v2LastTurnEndAt, sanitizeToolArgs, appendToolLog,
    toolCallNames, canReplyToQQ, getSocialV2State, cfg, defaultWakeConfigV2, saveSocialV2State, social,
    SILENT_TURN_TIMEOUT_MS, pendingWakeKeys, disarmPendingWakeLease, wakeConfigUpdatedKeys,
    markReadCalledKeys, ensureWakeableV2, wakeConfigMissCount, armPendingWakeLease, deliverPrompt,
    buildWakeReminderPromptV2, scopeOwnerForSession, configWakeConfigForV2, pickWakeTriggersV2, mdToPlain,
    socialState, appendActivity, isSilentMarker, SILENT_MARKER, hasKnownTokenFragment, shouldAuditKey,
    SENSITIVE_RE, sendToQQ, isSocialEnabled, shouldBlockSilentReply, planSocialTimeline, sendBurstToQQ,
    fallbackReplyTextV2, sendFallbackReplyV2, wakeReasonSeq, parseStickerMarkers,
    scheduleTransientTurnRetry, reportTurnFailure, markTurnDelivered, autoAckDisplayedV2, markTurnForRetry,
    replayPendingWakeReasonsV2, scheduleCatchupWakeV2, cancelPendingEntry, registerPending,
    retireSessionOne,
    get slangLearnerSessionId() { return slangLearnerSessionId; },
    get currentMode() { return currentMode; },
    get state() { return state; },
  });

  const { handleChatCommand } = createMessageCommands({
    log, resetConversation, sendToQQ, readRoleState, GUEST_ROLE_NAME, allowed, sanitizeRoleName, listRoles,
    writeRoleState, path, ROOT, fs, describeEmotion, emotionCfgOf, resetMood, saveEmotionStore,
    listAttitude, describeAttitude, forgive,
    get state() { return state; },
    get currentMode() { return currentMode; },
    get emotionStore() { return emotionStore; },
  });

  const { receiveGroupMessage } = createGroupIncoming({
    segmentsToText, groupAddress, appendSocialV2Message, extractForwardIds, groupCorrection, log,
    videoMessageText, videoDirectives, logSanitizedVideoUrl, noteClipIntent, flushReadyVideosV2,
    claimXAlbumContinueV2, runXAlbumContinuationV2, xStatusIdOfV2, maybeHandleBiliShareV2,
    maybeHandleDyxShareV2, recordEmotionV2, feedSlangWindow, socialV2, appendActivity,
    getSocialV2State, scheduleWakeV2, evaluateWakeTriggerV2,
    get selfNickname() { return selfNickname; },
  });

  const { receiveSocialMessage } = createSocialIncoming({
    appendRecentMessage, socialState, appendSummary, log, triggerActiveDurationExit, mediaHintFor,
    scheduleSocialReply, isDirectAddress, enterActive, sanitizeUntrustedText, DIRECTION_HINT,
    SPACE_SPLIT_HINT, SILENT_MARKER, buildContextBlock, deliverPrompt,
  });

  const { handleIncoming } = createMessageIncoming({
    canonicalV2Key, convKey, modeAllowed, log, ignoredSender, incomingRef, recalledMessageRefs,
    inboundMessages, resolveGroupMemberName, resolveReplyInfo, segmentsToText, extractMediaFromSegments,
    quotedSenderIds, isSessionAllowedInCurrentMode, messageMediaStore, MAX_MEDIA_STORE_PER_KEY,
    noteInboundSenderV2, readRoleState, pending, handlePendingAnswer, appendActivity, sendToQQ,
    extractForwardIds, handleChatCommand, receiveGroupMessage,
    feedSlangWindow, roleCardByName, GUEST_ROLE_NAME, sanitizeUntrustedText, mediaHintFor, isSocialEnabled,
    receiveSocialMessage, deliverPrompt, sendQueueHintOnce,
    get currentMode() { return currentMode; },
    get dshReady() { return dshReady; },
  });

  const { runBiliDownload, runDyxDownload } = createVideoWorkers({
    gifDeliveryPolicy,
    path, STATE_DIR, biliPythonPath, process, cfg, ROOT, defaultCookiesFileFor, log, downloadBiliVideo,
    BILI_LIMITS, downloadWithYtDlp, fetchVideoViaEgo, fs, probeVideoMetaV2, probeVideoAudio, sendToQQ,
    videoSourceId, autoVideoAllowed, rememberVideoFileSource, appendActivity, sendReadyVideo,
    cleanupBiliCache, videoPlatformName, isXStatusLinkV2, xVideoNumber, isDouyinUrl, douyinAwemeId,
    resolveDouyinUrl, douyinPostKind, downloads, savePendingVideoV2, downloadDouyinImages, findBrowser,
    safeFetchBuffer, MAX_MEDIA_BYTES, MEDIA_FETCH_ALLOW_PORTS, acceptImageBuffer, sendImageToQQ,
    looksLikeUnknownSendError, recordMediaSafe, confirmedMessageId, downloadDouyinVideo,
    browseBackendForV2, douyinPlayCache, getXMediaViaFx: xProbeMedia, handoffMediaToAgentV2, xStatusId, sendXPhotosV2,
    biliNoteIntroV2, sendXAlbumNoteV2, fetchXVideoBuffer, ytdlpPlatform, resolveCookiesFileFor,
    downloadXDirectBuffer, fetchVideoViaDyx, videoDelivery, reportVideoJobFailure, formatBiliDurV2,
  });

  let { synthesizeVoiceForV2 } = createVoiceSynthesis({
    ttsCfg, path, ROOT, voiceCfg, fs, detectSpeechLang, log, reviewVoiceAudio, ttsReviewCfg, spawn,
    process, transcribeFile, textCoverage, asciiRefPath, speakerSimilarityEres, speakerSimilarity,
    mosScore, resolveReplyAudienceV2, emotionVoiceBiasV2, getStyle, resolveVoicePlan, VOICE_MARK_PROFILES,
    COMMON_VOICE_PHRASES, probeReference, setVoiceIdleMinutes, ensureCloneService, fetch,
    touchVoiceService, trimVoiceSilence, applyVoicePost, appendActivity,
    get lastTtsDegrade() { return lastTtsDegrade; },
    set lastTtsDegrade(value) { lastTtsDegrade = value; },
  });

  const { sendWakePromptV2 } = createGroupWakeDelivery({
    cfg, socialV2, isSessionAllowedInCurrentMode, log, getSocialV2State, scopeOwnerFor,
    isConversationBusyV2, wakeReasonSeq, isDirectedWakeReason, steerBusySessionV2, wakeReasonWithSeq,
    canonicalV2Key, deferBusyWakeV2, beginWakeV2, slotKeyForScope, baseKeyOfConv, pendingWakeKeyOf,
    pendingWakeKeys, armPendingWakeLease, deliverPrompt, syncSessionTitle, disarmPendingWakeLease,
    get currentMode() { return currentMode; },
    get dshReady() { return dshReady; },
  });

  bot.onPrivateMessage(async (event) => {
    // 统一按字符串比较：网关可能把 id 序列化成 number/string 混用，
    // 用 `===` 漏掉自己发的消息会进入正常处理（reserved2 下 AI 会回答自己 / chat 下可能回复循环）。
    if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    if (!noteSelfId(event?.self_id, 'private')) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
      || String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
    if (!noteSelfId(event?.self_id, 'group')) return;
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
      // 钩子看门狗：记录“真正收到他人消息”的时刻（message 且 sender≠self）。
      if (post === 'message') {
        const chatUid = event?.sender?.user_id ?? event?.user_id;
        if (String(chatUid ?? '') !== String(event?.self_id ?? '')) snowlumaHealth.lastChatAt = Date.now();
      }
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
      if (login?.user_id != null) noteSelfId(login.user_id, 'get_login_info');
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        selfDisplayName = String(login.nickname).trim();
        log(`机器人昵称: ${login.nickname}`);
      }
      if (login?.user_id != null) {
        selfUserId = String(login.user_id);
        restoreVoiceOutboxWhenReady();
        resumeVideoWorkV2();
      }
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
    if (acceptWsToken) cfg.snowluma.wsAccessToken = wsToken;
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
        ...(acceptWsToken ? { wsAccessToken: wsToken } : {}),
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（否则要等下一轮退避，最长要好几秒）
    if (wsChanged) {
      // 2026-11-05 审计修复：这里原来是 close()+connect() 硬切，而 SDK 自己也挂在
      // reconnect: true 上 —— 两条重连源同一时刻都去建连，旧 socket 的 close 迟到
      // 还会把新连接引用清掉（日志里连续 1006、桥接活着但收发全废）。
      // 现在先关掉 SDK 的自动重连，手动建一次，稳定后再交还给 SDK。
      const prevReconnect = bot.reconnect;
      try { bot.reconnect = false; } catch {}
      try { bot.close(1000, 'token-refresh'); } catch {}
      try { bot.connect().catch(() => {}); } catch {}
      setTimeout(() => { try { bot.reconnect = prevReconnect; } catch {} }, 10000);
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
  // 2026-11-14 加：连续失败计数。网关断连时原来只静默刷「自愈失败」，主人在私聊里
  // 只会看到「莫名其妙不回消息」。连续 3 次就明确说清楚是网关没起/QQ 没登录。
  let tokenHealFailStreak = 0;
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 节流：close 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        tokenHealFailStreak += 1;
        if (tokenHealFailStreak === 3) {
          log('🚨 OneBot 网关连续 3 次连不上：收发消息会全部失败。请确认 SnowLuma/QQ 在运行（http://127.0.0.1:3001）。');
        }
        log(`⚠️ token 自愈失败（第 ${tokenHealFailStreak} 次，${reason}）：${r.error}`);
        return;
      }
      if (tokenHealFailStreak > 0) {
        log(`✅ OneBot 网关已恢复（此前连续失败 ${tokenHealFailStreak} 次）`);
        tokenHealFailStreak = 0;
      }
      await applyHealedTokens(r);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
    }
  }

  // 【2026-11-14 修·日志刷屏】SDK 自带后台重连，断线期间每 30 秒就会 close 一次：
  // 原来每次 close 都打一行「重连中…」并触发一次 token 自愈（自愈要扫本机端口），
  // 一天能刷出 4 MB 日志。前 3 次照常记，之后 5 分钟内只静默；自愈也一并节流。
  let wsCloseCount = 0;
  let wsCloseLogAt = 0;
  let wsHealAt = 0;
  bot.on('close', (info) => {
    snowlumaHealth.connected = false;
    wsCloseCount += 1;
    const nowTs = Date.now();
    const quiet = wsCloseCount > 3 && nowTs - wsCloseLogAt < 300000;
    if (!quiet) {
      wsCloseLogAt = nowTs;
      log(`SnowLuma 连接断开（code=${info?.code ?? '?'}），重连中…（第 ${wsCloseCount} 次${wsCloseCount > 3 ? '；之后 5 分钟内的重复断线不再逐条记' : ''}）`);
    }
    if (quiet) return;
    if (nowTs - wsHealAt < 60000) return;
    wsHealAt = nowTs;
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
  startHookWatchdog();
  startConsoleServer();

  await pumpMux();
}

const lifecycle = createBridgeLifecycle({
  process, log, flushEmotionStore:()=>{if (emotionDirty) flushEmotionStore(); else if (emotionWritable) emotionReplay.persist();}, saveState, releaseLock,
  traceExit(code) {
    fs.appendFileSync(path.join(STATE_DIR, 'exit-trace.log'),
      `${new Date().toISOString()} exit code=${code ?? '?'} pid=${process.pid} uptime=${Math.round(process.uptime())}s\n`);
  },
});

lifecycle.listen();
main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});

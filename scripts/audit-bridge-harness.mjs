import { resolveInstalledPreset, synchronizePreset } from '../src/preset-sync.js';
import { renderPatch } from './build-agent-preset-patches.mjs';
// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { isDeepStrictEqual } from 'node:util';
import { backupLocalFile } from '../src/local-backup.js';
import { createVideoDeliveryTracker, videoFileId, videoSourceId } from '../src/video-delivery.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as mediaNormalize from '../src/media-normalize.js';
import * as forward from '../src/forward.js';
import * as slang from '../src/slang-learner.js';
import * as sticker from '../src/sticker-lib.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as roleCard from '../src/role-card.js';
import * as stateAcl from '../src/state-acl.mjs';
import { persistSnowLumaEndpoint, persistToken } from '../src/snowluma-conn.js';
import * as attitude from '../src/attitude.js';
// 2026-10-31：情绪引擎（src/emotion.js）已经是 bridge.js 的真依赖 —— 记仇分、好感、每会话心情
// 都从它来，attitude.js 退到只提供文案与「这句算不算骂」的判定。VM 里 import 全被剥掉、靠
// context 注入绑定，这里漏了就等于 observe / snapshotOf / formatEmotionPrompt 全都不存在，
// 于是「此刻的心情」段永远渲染不出来，老记仇段也跟着哑掉。
import * as emotion from '../src/emotion.js';
import { createEmotionReplay } from '../src/emotion-replay.js';
// 2026-10-31：bridge.js **模块级**（第 81 行，不在 main() 里）就执行
//   const douyinPlayCache = makePlayCache(path.join(STATE_DIR, 'douyin-play.json'));
// 所以漏注入不是"某条用例红"，而是整个 vm 在加载 bridge 顶层时直接
// ReferenceError: makePlayCache is not defined，auditReady 永远不 resolve ——
// 表现成 attitude/emotion 集成测试全红，看着像情绪逻辑坏了，其实只是桩少了一个绑定。
import * as douyin from '../src/douyin.js';
import * as activeWindow from '../src/active-window.js';
import * as videoFrames from '../src/video-frames.js';
// 2026-10-28：bridge.js 现在从 ./nekowhale-stickers.js 直接 import
// parseStickerMarkers / resolveSticker / ensureStickerFile / stickerPromptHint。
// VM 里 import 全被剥掉、靠 context 注入绑定，这里漏了就等于这四个函数不存在 ——
// 于是 R1/R2/R15/#29 全部报 `parseStickerMarkers is not defined`
// / `stickerPromptHint is not defined`（生产没问题，是测试桩陈旧）。
import * as nekowhale from '../src/nekowhale-stickers.js';
import { unwrap, createTurnCollector } from '../src/dsh-client.js';
import { createReplyOriginTracker } from '../src/reply-origin.js';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {}, fixtures = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false },
    // 作息窗口必须关掉：默认配置里它是有规则的（工作日 12:00-14:00 / 18:00-22:00 / 周末全天），
    // 于是**测试结果随墙上时钟漂**——14:00 之前 R1/R2/R3/R4/R15 全绿，一过 14:00 全变成
    // "作息静默中：当前不在活跃时段"，看起来像代码坏了。测试必须与时间无关。
    // 想测作息窗口本身的用例自己传 config.activeWindow 覆盖。
    activeWindow: { enabled: false },
    ...config,
  }));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // 额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  // key 一律相对 temp —— 'state/emotion.json'、'state/attitude.json' 这种状态文件也能直接预置：
  // 下面会把 bridge 的 import.meta.url 指到 temp/src/bridge.js，于是它的 STATE_DIR = temp/state，
  // 写进去就等于"进程启动时已经存在的内容"。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], forgotten: [], cancelled: [], images: [], faces: [], http: [], responded: [] };
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用 sendChain，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    // fetch_custom_face_detail：同步收藏表情的 HTTP 兜底路径要拿到**数组**（WS 失败时用）。
    if (action === 'fetch_custom_face_detail') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: [{ emoji_id: 'http-fixture-sticker', resId: 'http-fixture-sticker', url: 'https://public.invalid/http-sticker', md5: 'AABBCCDDEEFF00112233445566778899', desc: 'HTTP 兜底表情' }]
        })
      };
    }
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id), forget: (id) => calls.forgotten.push(id) },
    // settings.describe 的默认桩：没有 qq-mode 命名空间 ⇒ refreshMode() 回退到本地 mode.json。
    // 测试可覆盖它来验证「DSH 设置里的空 ownerQQ 不得覆盖 config.json」等契约。
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      // 真实的 DSH 会采用调用方预分配的 sessionId（host-apiproxy：`payload.sessionId ?? session-<uuid>`），
    // 夹具必须同样照做，否则「执行期会话绑定」在测试里永远看不到绑定形态的 id。
    create: async (params) => { calls.created.push(params); return success({ sessionId: params?.sessionId ?? `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async (params) => { calls.responded.push(params); return success({}); },
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    // 合并转发展开用：fixture 网关只会认识 fixtures.forward 里登记过的 id。
    async raw(action, params = {}) {
      calls.raw = calls.raw ?? [];
      calls.raw.push({ action, params });
      if (action === 'get_forward_msg') {
        const hit = (fixtures.forward ?? {})[params.id];
        if (!hit) throw new Error(`get_forward_msg 失败：未知转发 id ${params.id}`);
        return hit;
      }
      return { status: 'ok', retcode: 0, data: [] };
    }
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getMessage(id) { return fixtures.messages?.[id] ?? null; }
    async getImage({ file }) {
      calls.images.push(file);

      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request(action, params = {}) {
      // 群成员列表：v2 读工具 qq_get_group_members 会用到（含 WS 不可用时的 HTTP 兜底路径）。
      if (action === 'get_group_member_list') {
        return {
          status: 'ok', retcode: 0,
          data: [
            { user_id: 111, nickname: '小明', card: '小明', role: 'member' },
            { user_id: 222, nickname: '路人', card: '' },
            { user_id: 123, nickname: '管理员', card: '群主', role: 'owner' }
          ]
        };
      }
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] };
    }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  const setStickerEntries = (next) => { stickerEntries = Array.isArray(next) ? next : []; };
  const getStickerEntries = () => stickerEntries;
  return {
    syncInstalledPreset, installedPresetYaml, ensureSession, ensureSlangLearnerSession, runSlangResearch, resolvePresetName, deliverPrompt, drainPromptQueue,
    applyHealedTokens, reportTurnFailure, recordVoiceSentV2, rediscoverDshBase,
    getSlangEntries: () => slangEntries,
    completeLearnerTurn(sessionId, output) {
      const waiters = learnerWaiters.get(sessionId) ?? [];
      const waiter = waiters.shift();
      if (!waiter) return false;
      if (!waiters.length) learnerWaiters.delete(sessionId);
      clearTimeout(waiter.timer);
      waiter.resolve(output);
      return true;
    },
    sendToQQ, sendBurstToQQ, sendMessagesV2, sendStickerV2, handleIncoming, handleRecallNotice, handlePokeNotice, handlePendingAnswer, pending, startConsoleServer, cfg, state, api, promptQueues, forwardMediaRefs, rememberForwardMedia, forwardMediaKey, setStickerEntries, getStickerEntries,
    getSocialV2State, appendSocialV2Message, recordSentMessagesV2,
    // 2026-11-14：自动收尾（queueAutoCloseV2/maybeAutoCloseV2）由 socialLoopTick 驱动，
    // 而 harness 把 setInterval 桩成空实现，测试只能手动推 tick —— 三个符号都交出来。
    queueAutoCloseV2, maybeAutoCloseV2, socialLoopTick,
    buildWakePromptV2, buildWakeSnapshotV2, sendWakePromptV2, socialV2,
    prefetchForward, forwardHintsForWake, forwardHints, deliverPromptNow,
    syncStickerLibrary, listStickersForV2, getStickerImageData, resolveStickerEntry,
    refreshMode, modeAllowed, trackTurnEvent, replayPendingWakeReasonsV2,
    scheduleCatchupWakeV2, autoAckDisplayedV2, noteModelMessagesV2, requestedReadThroughSeqV2, rotateOversizedContexts,
    // 2026-11-14：turnStartUnreadSeq 这个 Map 已从 bridge.js 删除（改用「未读缓冲差集」判据），
    // 导出它还留在 harness 里会让整个 VM 装载直接抛 ReferenceError —— 所有用例一起挂。
    collectors, reverse, setupSleepTimerV2,
    handleSessionSnapshot, replayDeferredDeliveries, deliveryCursors, dispatchDshFrame, sessionPolicy, replyOrigins, submitBridgePrompt,
    getInitialPrompt, setInitialPrompt, loadInitialPrompts, formatInitialPromptV2,
    initialPrompts, initialPromptMaxChars,
    extractMediaFromSegments, segmentsToText, fetchOneBotImage, fetchMediaData, resolveMediaList,
    emojiCdnCandidates, getImageDimensions, acceptImageBuffer, MAX_MEDIA_BYTES, bot,
    isConversationBusyV2, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    settingFromDshNamespace, selfIdentityTextV2, buildWakeReminderPromptV2,
    getMode() { return currentMode; },
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue, retireSession, findChickenRunning, sendChainFor,
    startBiliVideoJob, startDyxVideoJob, noteBiliWakeV2, flushBiliPendingV2,
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator,
    voiceBudgetCheck, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk,
    // 情绪（emotion.js）的桥接胶水：这些名字都在 bridge.js 里有真实定义（不在 src/ 里另造一套），
    // 测试拿到的是线上同一个 emotionStore 和同一个 emotionCfgOf —— 不在测试里复刻
    // 「心情怎么算」，否则测的就不是真实链路。emotionStore 是 let，随进程一辈子只赋值一次，
    // 这里交出的是同一个对象引用，observe/soothe 都是就地改它，所以断言拿得到最新读数。
    // 注：recordSentMessagesV2 在上面（getSocialV2State 那行）早就导出了；noteSelfSpoke /
    // observe / snapshotOf / describeEmotion 属于 emotion 模块，测试直接 import '../src/emotion.js'。
    emotionStore, saveEmotionStore, emotionCfgOf,
    recordEmotionV2, sootheEmotionV2, formatEmotionV2, emotionVoiceBiasV2,
    noteInboundSenderV2, resolveReplyAudienceV2, emotionReplay,
    setMode(value) { currentMode = value; modeKnown = true; },
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = 'standard'; },
    resetEpoch() { sessionEpoch++; },
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, isDeepStrictEqual, backupLocalFile,
    createVideoDeliveryTracker, videoFileId, videoSourceId, console: { log() {}, error() {} },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    guardAlreadyRunning: () => false,
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector, createReplyOriginTracker,
    // DSH 端点自愈（#63）只在探活失败时调用；夹具里给一个桩，避免测试真的去扫本机端口。
    // 需要验证自愈逻辑的用例可以用 globals 覆盖它。
    discoverDshBaseUrl: async () => null,
    resolveInstalledPreset, synchronizePreset, renderPatch, persistSnowLumaEndpoint, persistToken,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...slang, ...sticker,
    ...modelPrices, ...tokenLedger, ...voiceLib, ...stateAcl, ...presetPrompt, ...roleCard, ...attitude, ...activeWindow,
    ...emotion, createEmotionReplay,
    // douyin 的 makePlayCache 在 bridge.js 模块级就要用（建播放地址缓存），不在 main() 里：
    // 少这一行不是某个用例失败，是整份 harness 在 bridge 顶层就挂，全部集成测试跟着红。
    ...douyin,
    ...nekowhale,
    // 桥接的出图出口会调归一化（体积/动图抽帧）：VM 里必须能拿到这几个函数。
    normalizeImageForModel: mediaNormalize.normalizeImageForModel,
    sniffImage: mediaNormalize.sniffImage,
    planNormalization: mediaNormalize.planNormalization,
    planAnimation: mediaNormalize.planAnimation,
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      return {
        path: changed ? `${file}.vol` : file,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    // 桥接顶层的 videoLimits 会读 VIDEO_DEFAULTS（视频抽帧上限）。VM 里 import 被剥掉，
    // 这里不提供就会在 main() 里直接 ReferenceError，整套 regressions 全红。
    ...videoFrames,
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData, describeAge, sanitizeUntrustedText }; })());`, context);
  // 严格模式：bridge.js 在生产里是 ESM（严格），而 vm 默认是 sloppy —— 后者会把
  // 「赋值给未声明变量」变成隐式全局，把 ReferenceError 藏起来（真的因此漏过一个：
  // #83 把模块级 sendChain 换成按会话 Map 后，语音/表情发送里的两处赋值没写 let，
  // 测试全绿、生产必炸）。夹具必须与生产同模式。
  vm.runInContext('"use strict";\n' + source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  bridge.setPresets(['standard', 'qq-chat-v2']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, async close() {
    for (const timer of timers) clearTimeout(timer);
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}

export async function startFixtureQqTurn(h, key, { prompt, reason = '', turn = 1 } = {}) {
  if (!prompt) {
    const sessionId = await h.ensureSession(key);
    await h.submitBridgePrompt(sessionId, [{ type: 'text', text: 'fixture QQ message' }], { wakeReason: reason });
    prompt = h.calls.prompts.at(-1);
  }
  const { sessionId, requestId } = prompt;
  h.replyOrigins.observe(sessionId, { type: 'turn/start', data: { turn } });
  h.replyOrigins.observe(sessionId, { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } });
  return sessionId;
}

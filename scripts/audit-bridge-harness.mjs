// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import { registerHooks } from 'node:module';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { isDeepStrictEqual } from 'node:util';
import { backupLocalFile } from '../src/local-backup.js';
import { createVideoDeliveryTracker, videoFileId, videoSourceId } from '../src/video-delivery.js';
import * as videoClip from '../src/video-clip.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as mediaNormalize from '../src/media-normalize.js';
import * as forward from '../src/forward.js';
import * as slang from '../src/slang-learner.js';
import * as chatRelevance from '../src/chat-relevance.js';
import * as sticker from '../src/sticker-lib.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
// preset-prompt / dsh-client / build-agent-preset-patches 静态 import 了 js-yaml（dsh-client 还
// import 了 @deepseek-ai/dsh-host-apiproxy），所以它们必须在下面「离线依赖引导」之后动态加载 ——
// 否则没装 node_modules 的机器上整份夹具在链接期就崩，四个集成测试全红。
import * as roleCard from '../src/role-card.js';
import * as socialReplyPolicy from '../src/social-reply-policy.js';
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
import * as videoFrames from '../src/video-frames.js';
// 2026-10-28：bridge.js 现在从 ./nekowhale-stickers.js 直接 import
// parseStickerMarkers / resolveSticker / ensureStickerFile / stickerPromptHint。
// VM 里 import 全被剥掉、靠 context 注入绑定，这里漏了就等于这四个函数不存在 ——
// 于是 R1/R2/R15/#29 全部报 `parseStickerMarkers is not defined`
// / `stickerPromptHint is not defined`（生产没问题，是测试桩陈旧）。
import * as nekowhale from '../src/nekowhale-stickers.js';
// dsh-client 见上：js-yaml + host-apiproxy，动态加载。
import { createReplyOriginTracker } from '../src/reply-origin.js';
import { dshModulesDir } from './dsh-modules.mjs';
// 2026-12-08：语音链路拆成三个模块（voice-ensure / voice-marks / voice-outbox），bridge.js 直接
// import 它们。VM 里 import 被剥掉、全靠 context 注入，夹具漏一个绑定就是整段 ReferenceError ——
// 看着像「语音坏了」，其实只是桩陈旧。这里把真模块接进来，只把**会碰 GPU / 网络**的那几个函数
// 换成惰性桩（见 bridgeHarness 里的 context），各测试仍可用 globals 覆盖。
import * as voiceEnsure from '../src/voice-ensure.js';
import * as voiceMarks from '../src/voice-marks.js';
import { createVoiceOutbox as createVoiceOutboxImpl } from '../src/voice-outbox.js';
import * as messageSendQueue from '../src/message-send-queue.js';
import * as messageDelivery from '../src/message-delivery.js';
import * as voicePersistence from '../src/voice-persistence.js';
import * as boundedJson from '../src/bounded-json.js';
import * as workspaceReset from '../src/workspace-reset.js';
import * as restartState from '../src/restart-state.js';
import * as bridgeKeys from '../src/bridge-keys.js';
import * as agentTokens from '../src/agent-tokens.js';
import * as bridgeText from '../src/bridge-text.js';
import * as mediaSegments from '../src/media/segments.js';
import * as bridgeLog from '../src/bridge-log.js';
import * as bridgeConfig from '../src/bridge-config.js';
import * as bridgeRuntime from '../src/bridge-runtime.js';
import * as bridgeEmotionStore from '../src/emotion/bridge-store.js';
import * as bridgeSegments from '../src/bridge-segments.js';
import * as bridgeInitialPrompts from '../src/bridge-initial-prompts.js';
import * as mediaCacheCleanup from '../src/media/cache-cleanup.js';
import * as bridgeProfile from '../src/bridge-profile.js';
import * as bridgeSupport from '../src/bridge-support.js';
import * as bridgeToolLog from '../src/bridge-tool-log.js';
import * as dshModelDefaults from '../src/dsh-model-defaults.js';
import * as bridgeRole from '../src/bridge-role.js';
import * as videoDelivery from '../src/video-delivery.js';
import { isVoiceOutputEnabled, normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS } from '../src/social-tool-flags.js';
// 分槽记忆与唤醒配置的策略模块：bridge.js 用**命名空间**导入（groupMemoryPolicy.xxx），
// 所以下面要整份命名空间注入，不能只平铺导出的函数名。
import * as groupMemoryPolicy from '../src/group-memory.js';
import * as groupWakePolicy from '../src/group-wake.js';
// 会话创建协调器（纯模块）：bridge.js 的 ensureSession 靠它合并同代并发并丢弃过期会话。
import * as sessionCreation from '../src/session-creation.js';

// ── 离线依赖引导 ────────────────────────────────────────────────────────────
// 夹具要加载**真实的** bridge 依赖（preset-prompt / dsh-client / build-agent-preset-patches），
// 它们静态 import 了 js-yaml，dsh-client 还 import 了 @deepseek-ai/dsh-host-apiproxy。
// 仓库装了 node_modules 时一切照旧；没跑过 `npm install` 的机器（本次派工的沙箱就是）上这两个
// specifier 解析不到，整份夹具会在链接期崩掉，四个集成测试一起变红 —— 那是**前提没满足**，
// 不是实现坏了。所以这里补一层显式回退，并把实际来源单独暴露给测试输出：
//   · js-yaml：借用 DSH 安装目录里的副本（仓库已有 dshModulesDir() 这个既有口径）；
//   · @deepseek-ai/dsh-host-apiproxy：只在确实解析不到时给一个最小基类 —— 夹具本来就把
//     NodeApiClient 整个换成假 api 对象，这个基类在生产路径上不会被用到。
// 回退只影响「能不能加载」，绝不会让断言在缺依赖时静默通过。
const dependencySources = { jsYaml: 'local', hostApiProxy: 'local' };

function resolvable(specifier) {
  try { import.meta.resolve(specifier); return true; } catch { return false; }
}

const APIPROXY_STUB = [
  'export class AbstractApiClient {',
  '  constructor(timeoutMs = 0) { this.timeoutMs = timeoutMs; }',
  '  resolveBase() { throw new Error("测试夹具：host-apiproxy 未安装"); }',
  '  async callUnary() { throw new Error("测试夹具：host-apiproxy 未安装"); }',
  '}',
].join('\n');

{
  const mappings = [];
  if (!resolvable('js-yaml')) {
    let url = null;
    try { url = pathToFileURL(path.join(dshModulesDir(), 'js-yaml/index.js')).href; } catch { url = null; }
    if (url) { mappings.push({ specifier: 'js-yaml', url }); dependencySources.jsYaml = 'dsh-install'; }
    else dependencySources.jsYaml = 'missing';
  }
  if (!resolvable('@deepseek-ai/dsh-host-apiproxy/client')) {
    mappings.push({ specifier: '@deepseek-ai/dsh-host-apiproxy/client', url: `data:text/javascript,${encodeURIComponent(APIPROXY_STUB)}` });
    dependencySources.hostApiProxy = 'stub';
  }
  if (mappings.length) {
    if (typeof registerHooks === 'function') {
      registerHooks({
        resolve(specifier, context, nextResolve) {
          const hit = mappings.find((m) => m.specifier === specifier);
          return hit ? { url: hit.url, shortCircuit: true } : nextResolve(specifier, context);
        },
      });
      dependencySources.hook = 'registerHooks';
    } else {
      // Node < 22.15 没有 registerHooks：这时只能指望仓库自己装好了依赖。
      dependencySources.hook = 'unavailable';
    }
  }
}

const root = fileURLToPath(new URL('..', import.meta.url));

// bridge.js 里其余「纯本地、无外部依赖」的模块：VM 剥掉了 import，全靠 context 注入。
// 漏一个绑定不会报「夹具缺东西」，而是在某条具体用例里变成 `xxx is not defined` ——
// 看起来像实现坏了。这里按 bridge.js 的 import 清单补齐；某个模块加载失败只记进
// missingFixtureModules，不抛 —— 测试据此断言「夹具注入面完整」，而不是等用例莫名其妙报 not defined。
// 刻意排除两个由夹具显式桩住的名字：guard.mjs（guardAlreadyRunning）与 dsh-endpoint.js
// （discoverDshBaseUrl）—— 真实实现会去扫本机端口，测试不该做那件事。
const OPTIONAL_BRIDGE_MODULES = [ // 路径相对本文件：../src/ 下的本地模块
  "../src/config-store.js",
  "../src/emotion/storage.js",
  "../src/role-store.js",
  "../src/console/router.js",
  "../src/group-delivery.js",
  "../src/console/text-delivery.js",
  "../src/group-wake-delivery.js",
  "../src/voice-synthesis.js", "../src/voice-defaults.js", "../src/ffmpeg-path.js",
  "../src/media/video-workers.js",
  "../src/video-send/index.js",
  "../src/media/video-sender.js",
  "../src/media/image-sender.js",
  "../src/media/video-outbox.js",
  "../src/console/voice-actions.js",
  "../src/message-incoming.js",
  "../src/social-incoming.js",
  "../src/group-incoming.js",
  "../src/message-commands.js",
  "../src/message-turns.js",
  "../src/message-replay.js",
  "../src/message-cursors.js",
  "../src/message-prompt-queue.js",
  "../src/group-wake-prompt.js",
  "../src/media/video-clip-handler.js",
  "../src/media/video-clip-route.js",
  "../src/group-reply-context.js",
  "../src/message-outbound-policy.js",
  "../src/console/restart.js",
  "../src/console/session-actions.js",
  "../src/media/file-send-route.js",
  "../src/media/save-route.js",
  "../src/console/image-messages.js",
  "../src/console/web.js",
  "../src/console/messaging.js",
  "../src/bridge-lifecycle.js",
  "../src/console/gallery.js",
  "../src/media/download-routes.js",
  "../src/media/video-gif-route.js",
  "../src/media/video-frames-route.js",
  "../src/console/group-access.js",
  "../src/console/group-state.js",
  "../src/console/group-prompt.js",
  "../src/console/group-history.js",
  "../src/console/group-wake.js",
  "../src/console/group-wait.js",
  "../src/console/group-forward.js",
  "../src/console/group-members.js",
  "../src/console/group-send.js",
  "../src/console/group-stickers.js",
  "../src/console/voice-profiles.js",
  "../src/console/avatar.js",
  "../src/group-send-policy.js",
  "../src/ffmpeg-async.js",
  "../src/qq-video-preparation.js",
  "../src/console/mode.js",
  "../src/console/access.js",
  "../src/console/models.js",
  "../src/console/security.js",
  "../src/console/social.js",
  "../src/console/config.js",
  "../src/console/simulation.js",
  "../src/console/status.js",
  "../src/sticker-runtime.js",
  "../src/slang-runtime.js",
  "../src/session-store.js", "../src/media/onebot-input.js",
  "../src/session-runtime.js", "../src/session-state-merge.js",
  "../src/social-reply-scheduler.js",
  "../src/console/roles.js",
  "../src/console/presets.js",
  "../src/console/slang.js",
  "../src/console/memes.js",
  "../src/console/sessions.js",
  "../src/console/operations.js",
  "../src/console/emotion.js",
  "../src/console/stickers.js",
  "../src/console/feedback.js",
  "../src/console/memory.js",
  "../src/console/loras.js",
  "../src/console/tokens.js",
    "../src/context-replies.js", "../src/chat-persona.js", "../src/group-context.js", "../src/group-history.js", "../src/group-state.js", "../src/group-scheduler.js",
    "../src/wake-checkpoint.js", "../src/wake-recovery.js", "../src/wake-resume.js",
   "../src/meme-wiki.js", "../src/draw-gate.js", "../src/draw-prompt.js", "../src/lookup.js",
  "../src/http-client.js", "../src/voice-clone.js", "../src/voice-plan.js", "../src/voice-review.js", "../src/voice-quality.js", "../src/singing.js",
  "../src/selfcheck.js", "../src/bili-video.js", "../src/dyx-video.js", "../src/dyx-video-ego.js", "../src/x-video-fx.js", "../src/x-policy.js", "../src/x-fetch-pipeline.js", "../src/ytdlp-video.js", "../src/ytdlp-merge.js",
  "../src/video-clip.js", "../src/share-card.js", "../src/video-link-batch.js", "../src/video-directives.js", "../src/media-delivery.js", "../src/video-download-scheduler.js", "../src/resource-budget.js",
  "../src/album-delivery.js",
  "../src/sing-outbox.js",
  "../src/ego-cookies.js", "../src/web-read.js", "../src/web-browse.js", "../src/chrome-attach.js", "../src/ego-browse.js", "../src/media-fetch.js",
  "../src/video-gif.js", "../src/gallery-dl.js", "../src/x-tweet-ego.js", "../src/snowluma-hook-watchdog.js", "../src/config-docs.js", "../src/voice-listen.js",
  "../src/asmr.js",
];

let optionalBridgeModulesPromise = null;
function loadOptionalBridgeModules() {
  optionalBridgeModulesPromise ??= (async () => {
    const exports = {};
    const failed = [];
    for (const specifier of OPTIONAL_BRIDGE_MODULES) {
      try { Object.assign(exports, await import(specifier)); } catch (error) { failed.push({ specifier, error }); }
    }
    return { exports, failed };
  })();
  return optionalBridgeModulesPromise;
}

// 注入面自检用：只保留「一共绑上多少个符号」这个读数，缺哪个由 failed 列表单独报。
/** 夹具里 js-yaml / host-apiproxy 的真实来源（'local' = 仓库 node_modules）。 */
export function harnessDependencyReport() {
  return { ...dependencySources };
}

// 静态 import 了第三方的夹具依赖：只在依赖引导之后加载一次（ESM 缓存，重复调用无成本）。
let fixtureModulesPromise = null;
function loadFixtureModules() {
  fixtureModulesPromise ??= (async () => {
    const out = { failed: [] };
    const load = async (key, specifier) => {
      try { out[key] = await import(specifier); } catch (error) { out.failed.push({ key, specifier, error }); }
    };
    await Promise.all([
      load('presetSync', '../src/preset-sync.js'),
      load('dshClient', '../src/dsh-client.js'),
      load('presetPrompt', '../src/preset-prompt.js'),
      load('patchBuilder', '../scripts/build-agent-preset-patches.mjs'),
    ]);
    return out;
  })();
  return fixtureModulesPromise;
}

export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {}, fixtures = {} } = {}) {
  const [fixture, optionalModules] = await Promise.all([loadFixtureModules(), loadOptionalBridgeModules()]);
  if (fixture.failed.length) {
    const error = new Error('测试夹具依赖加载失败：'
      + fixture.failed.map((f) => `${f.specifier}（${String(f.error?.message ?? f.error).split('\n')[0]}）`).join('；')
      + '。先跑 npm install，或设置 DSH_INSTALL_MODULES 指向已安装的 DSH/node_modules。');
    error.code = 'HARNESS_DEPENDENCIES_MISSING';
    error.missing = fixture.failed.map((f) => f.specifier);
    throw error;
  }
  const { resolveInstalledPreset, synchronizePreset } = fixture.presetSync;
  const { unwrap, createTurnCollector } = fixture.dshClient;
  const { renderPatch } = fixture.patchBuilder;
  const presetPrompt = fixture.presetPrompt;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'public'));
  fs.copyFileSync(new URL('../public/console-login.html',import.meta.url),path.join(temp,'public','console-login.html'));
  fs.mkdirSync(path.join(temp, 'state'));
  fs.mkdirSync(path.join(temp, 'tools', 'ffmpeg'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), 'fixture');
  fs.writeFileSync(path.join(temp, 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'), 'fixture');
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false },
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
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], forgotten: [], cancelled: [], images: [], faces: [], http: [], responded: [], videoDownloads: [] };
  // 下载模块自行导入子进程和网络依赖，VM 的 spawn/fetch 桩覆盖不到它们。
  // 逐路记录离线回退，测试可用 globals 注入指定下载结果。
  const offlineVideoDownload = provider => async url => {
    calls.videoDownloads.push({ provider, url });
    return { ok: false, stage: 'probe', error: 'offline fixture: ' + provider };
  };
  // 语音出站队列的合成/发送记录（队列本身是真的，只有网络与 GPU 是假的）。
  const voiceOutboxEvents = [];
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
    if (/^send_(group|private)_msg$/.test(action)) {
      const messageId = 9000 + calls.http.filter(entry => /^send_(group|private)_msg$/.test(entry.url.split('/').pop())).length;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: messageId } }) };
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
    async sendPrivateMessage(id, message) { calls.sent.push({ kind: 'private', id, text: message, message }); return { message_id: calls.sent.length }; }
    async sendGroupMessage(id, message) { calls.sent.push({ kind: 'group', id, text: message, message }); return { message_id: calls.sent.length }; }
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
  const startup = source.indexOf('lifecycle.listen();');
  if (startup < 0) throw new Error('找不到桥接启动边界');
  source = source.slice(0, startup);
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  const setStickerEntries = (next) => { stickerEntries = Array.isArray(next) ? next : []; };
  const getStickerEntries = () => stickerEntries;
  return {
    closeGroupMirror: () => groupState.closeMirror(),
    syncInstalledPreset, installedPresetYaml, ensureSession, ensureSlangLearnerSession, runSlangResearch, resolvePresetName, deliverPrompt, drainPromptQueue,
    applyHealedTokens, reportTurnFailure, recordVoiceSentV2, rediscoverDshBase, checkDsh,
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
    pendingWaits, activeWaits, ensureChatModel, getSocialV2State, appendSocialV2Message, recordSentMessagesV2,
    // 2026-11-14：自动收尾（queueAutoCloseV2/maybeAutoCloseV2）由 socialLoopTick 驱动，
    // 而 harness 把 setInterval 桩成空实现，测试只能手动推 tick —— 三个符号都交出来。
    queueAutoCloseV2, maybeAutoCloseV2, socialLoopTick,
    buildWakePromptV2, buildWakeSnapshotV2, sendWakePromptV2, evaluateWakeTriggerV2, socialV2,
    scheduleWakeV2, saveSocialV2State, deferBusyWakeV2,
    prefetchForward, forwardHintsForWake, forwardHints, deliverPromptNow,
    syncStickerLibrary, listStickersForV2, getStickerImageData, resolveStickerEntry,
    refreshMode, modeAllowed, trackTurnEvent, replayPendingWakeReasonsV2,
    scheduleCatchupWakeV2, autoAckDisplayedV2, noteModelMessagesV2, requestedReadThroughSeqV2, rotateOversizedContexts,
    // 2026-11-14：turnStartUnreadSeq 这个 Map 已从 bridge.js 删除（改用「未读缓冲差集」判据），
    // 导出它还留在 harness 里会让整个 VM 装载直接抛 ReferenceError —— 所有用例一起挂。
    collectors, reverse, setupSleepTimerV2, defaultWakeConfigV2, computeGapsV2, socialState, videoDirectives,
    handleSessionSnapshot, replayDeferredDeliveries, pendingDeliveryReplays, deliveryCursors, dispatchDshFrame, sessionPolicy, replyOrigins, submitBridgePrompt,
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
    flushQueue, retireSession, sendChainFor: messageSendQueue.current, videoDelivery, handleVideoClipRequest,
    recentOutboundMessageIds, sendImageToQQ, uploadVideoToQQ,
    setVideoProbe(fn) { videoProbeOverride = fn; },
    // 仅替换这个 VM 内的媒体动作，标记拆分、分支选择和 OneBot 正文请求仍走桥接。
    captureMarkerDeliveries(events) {
      synthesizeVoiceForV2 = async text => ({ path: text });
      sendVoiceDirectV2 = async (_key, text) => {
        events.push('voice:' + text);
        return { message_id: 1001 };
      };
      enqueueVoiceV2 = (_key, items) => events.push(...items.map(item => 'voice:' + item.text));
      enqueueSingV2 = (_key, songs) => events.push(...songs.map(song => 'sing:' + song));
      sendStickerRefs = async (_kind, _id, refs) => {
        events.push(...refs.map(ref => 'sticker:' + ref));
        return [{ message_id: 1002 }];
      };
      return onebotSend;
    },
    startBiliVideoJob, startDyxVideoJob, noteClipIntent, flushReadyVideosV2, flushBiliPendingV2, resumeVideoWorkV2, snowlumaHealth,
    voiceCfg, voiceLibrary, synthesizeVoiceForV2, resolveVoicePathForV2, resolveVoicePathForOperator,
    voiceBudgetCheck, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk, sendVoiceDirectV2, sendVideoPreviewToQQ,
    // 情绪（emotion.js）的桥接胶水：这些名字都在 bridge.js 里有真实定义（不在 src/ 里另造一套），
    // 测试拿到的是线上同一个 emotionStore 和同一个 emotionCfgOf —— 不在测试里复刻
    // 「心情怎么算」，否则测的就不是真实链路。emotionStore 是 let，随进程一辈子只赋值一次，
    // 这里交出的是同一个对象引用，observe/soothe 都是就地改它，所以断言拿得到最新读数。
    // 注：recordSentMessagesV2 在上面（getSocialV2State 那行）早就导出了；noteSelfSpoke /
    // observe / snapshotOf / describeEmotion 属于 emotion 模块，测试直接 import '../src/emotion.js'。
    emotionStore, saveEmotionStore, emotionCfgOf,
    recordEmotionV2, formatEmotionV2, emotionVoiceBiasV2,
    noteInboundSenderV2, resolveReplyAudienceV2, emotionReplay, mediaBlocked,
    setMode(value) { currentMode = value; modeKnown = true; },
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = 'standard'; },
    resetEpoch() { sessionEpoch++; },
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal,
    // 拆出来的模块在 Node realm 创建对象，VM 里的对象属于另一个 realm；
    // isDeepStrictEqual 会比较原型，同一份配置会被误判为不同。先克隆到同一 realm 再比较。
    isDeepStrictEqual: (a, b) => {
      try { return isDeepStrictEqual(structuredClone(a), structuredClone(b)); }
      catch { return isDeepStrictEqual(a, b); }
    },
    backupLocalFile,
    createVideoDeliveryTracker, videoFileId, videoSourceId, console: { log() {}, error() {} },
    ...messageDelivery,
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    execFile: () => { throw new Error('测试夹具禁止启动真实子进程'); },
    guardAlreadyRunning: () => false,
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    // 测试夹具禁止真实启动子进程；下载路由回归通过 globals.spawn 注入模拟子进程。
    spawn: () => { throw new Error('测试夹具禁止启动真实子进程'); },
    spawnSync: (command, args = []) => {
      if (/ffprobe(?:\.exe)?$/i.test(String(command)) && args.includes('format=duration')) {
        const duration = path.basename(String(args.at(-1))) === 'source.mp4' ? '60.000000\n'
          : path.basename(String(args.at(-1))) === 'fixture-clip.mp4' ? '10.000000\n'
          : '10.000000\n';
        return { status: 0, stdout: duration };
      }
      if (/ffprobe(?:\.exe)?$/i.test(String(command)) && args.includes('stream=width,height:format=duration')) return { status: 0, stdout: 'width=640\nheight=360\nduration=10\n' };
      return { status: 0, stdout: '' };
    },
    // 只追踪仍需在 close 时取消的定时器，避免压测期间每个请求都保留一个 Timeout。
    setTimeout(fn, ms, ...args) {
      const timer = setTimeout(function () {
        timers.delete(timer);
        fn.apply(this, args);
      }, ms);
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
      clearTimeout(timer);
    },
    setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector, createReplyOriginTracker,
    // DSH 端点自愈（#63）只在探活失败时调用；夹具里给一个桩，避免测试真的去扫本机端口。
    // 需要验证自愈逻辑的用例可以用 globals 覆盖它。
    discoverDshBaseUrl: async () => null,
    resolveInstalledPreset, synchronizePreset, renderPatch, persistSnowLumaEndpoint, persistToken,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...slang, ...sticker, ...chatRelevance,
    ...modelPrices, ...tokenLedger, ...voiceLib, ...stateAcl, ...presetPrompt, ...roleCard, ...socialReplyPolicy, ...attitude,
    ...emotion, createEmotionReplay,
    // douyin 的 makePlayCache 在 bridge.js 模块级就要用（建播放地址缓存），不在 main() 里：
    // 少这一行不是某个用例失败，是整份 harness 在 bridge 顶层就挂，全部集成测试跟着红。
    ...douyin,
    ...nekowhale,
    ...optionalModules.exports,
    // 进二代模式会预热热榜，离线用例不访问真实站点。
    hotList: async () => ({ platforms: {} }),
    downloadBiliVideo: offlineVideoDownload('bili'),
    downloadWithYtDlp: offlineVideoDownload('yt-dlp'),
    fetchVideoViaEgo: offlineVideoDownload('ego'),
    fetchVideoViaDyx: offlineVideoDownload('dyx'),
    // 默认沿用夹具的媒体桩。仅显式注入 runMediaProcess 的基准执行真实进程。
    runMediaProcess: async (command, args, { timeoutMs }) => context.spawnSync(command, args, { timeout: timeoutMs, encoding: 'utf8' }),
    hasAudioStreamAsync: globals.hasAudioStreamAsync ?? globals.hasAudioStream ?? optionalModules.exports.hasAudioStreamAsync,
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
    // ── 语音链路（2026-12-08 拆出的三个模块）────────────────────────────────
    // 标记解析是真的：它现在是纯函数，线上与测试必须跑同一份正则，否则
    // 「[voice:…] 原样留在气泡里」这类回归永远测不出来。
    ...voiceMarks,
    ...messageSendQueue,
    ...voicePersistence,
    ...boundedJson,
    ...workspaceReset,
    ...restartState,
    ...bridgeKeys, ...agentTokens, ...bridgeText, ...mediaSegments, ...bridgeLog, ...bridgeConfig, ...bridgeRuntime, ...bridgeEmotionStore, ...bridgeSegments, ...bridgeInitialPrompts, ...mediaCacheCleanup, ...bridgeProfile, ...bridgeSupport, ...bridgeToolLog, ...dshModelDefaults, ...bridgeRole,
    // 现代视频回执：bridge.js 用 imageReceiptStatus / albumUrlHash 判回执状态，
    // 只注入 tracker 的三个符号不够，缺那两个就是 ReferenceError。
    ...videoDelivery, ...videoClip, isVoiceOutputEnabled, normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS,
    // bridge.js 里这两处是命名空间导入：平铺注入只能提供函数名，命名空间对象本身必须单独给，
    // 否则 VM 里首个 groupMemoryPolicy.xxx / groupWakePolicy.xxx 就是 ReferenceError。
    groupMemoryPolicy, groupWakePolicy, ...sessionCreation,
    // GPU / 克隆服务生命周期在这里**必须是桩**：真跑 ensureCloneService 会拉起 voice-tool
    // 的克隆服务、占显存，reconcileVoiceState 还会扫端口读生产 state。要验证唤醒/退租逻辑
    // 的用例用 globals 覆盖这几个名字即可（globals 展开在最后）。
    ...voiceEnsure,
    ensureCloneService: async () => ({ ok: true, started: false, url: null }),
    touchVoiceService: () => {},
    setVoiceIdleMinutes: () => {},
    armVoiceIdleStop: () => null,
    reconcileVoiceState: async () => ({ ok: true, action: 'noop' }),
    // 出站队列要的是「真队列 + 假合成/假发送」：串行、去空标记、每次上限都按线上实现跑，
    // 但一次都不真的合成语音或发 QQ。测试想换掉整个队列用 globals.createVoiceOutbox。
    createVoiceOutbox: (deps = {}) => createVoiceOutboxImpl({
      ...deps,
      synthesize: async (text, opts = {}) => {
        voiceOutboxEvents.push({ ev: 'synthesize', text, opts });
        return { path: path.join(os.tmpdir(), 'voice-fixture.amr'), cached: false };
      },
      send: async (key, file) => {
        voiceOutboxEvents.push({ ev: 'send', key, file });
        return { messageId: 9001 };
      },
    }),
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
  // 真实安装形态：setup-dsh.mjs 会装好二代公共预设与主人完全体预设（qq-chat 已删除）。
  bridge.setPresets(['standard', 'qq-chat-v2', 'qq-chat-v2-owner']);
  bridge.setReady(true);
  return {
    ...bridge, calls, voiceOutboxEvents, temp,
    dependencies: harnessDependencyReport(),
    // 夹具注入面自检：缺了哪个可选模块（正常应为空数组）。
    missingFixtureModules: optionalModules.failed.map((f) => f.specifier),
    fixtureBindingCount: Object.keys(optionalModules.exports).length,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      // Windows cannot remove a SQLite file with a live data_version reader.
      optionalModules.exports.closeRevisionDb?.();
      bridge.closeGroupMirror();
      fs.rmSync(temp, { recursive: true, force: true });
    },
  };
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

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, atomicWriteJson, atomicWriteText } from './config-store.js';
import { normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS } from './social-tool-flags.js';
import { discoverDshLaunchToken } from './dsh-client.js';
import { applyRoleInjectLimit, ROLE_INJECT_MAX_CHARS_DEFAULT } from './role-store.js';

// 桥接启动配置：模式归一、config.json 读写/迁移、快照校验与默认配置合并。
// 由 bridge.js 传入 root/stateDir/logger，保持既有测试可注入临时目录。
export function createBridgeConfig({
  root,
  stateDir,
  log = () => {},
} = {}) {
  let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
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
const CONFIG_JSON_FILE = path.join(root, 'config.json');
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
  const tokenFile = path.join(stateDir, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, 'qq-activity.log'), 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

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
        batchWindowMs: 5000,
        maxWakePerMinute: 4,
        maxWakePerHour: 60,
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


  return {
    MODE_INPUT_ALIASES, VALID_MODES, normalizeModeInput, settingFromDshNamespace,
    CONFIG_JSON_FILE, persistConfigSettings, configWakeConfigForV2, migrateSettingsToConfigV2,
    readConfigSnapshot, readConfigObject, loadOrCreateConsoleToken, readActivityTail,
    normalizeOwnerQQ, normalizeIdList, ignoredSender, deepMergeDefaults,
    REASONING_EFFORT_OPTIONS, REASONING_EFFORT_DEFAULT, normalizeReasoningEffort, loadConfig,
    getRoleInjectMaxChars: () => roleInjectMaxChars,
    setRoleInjectMaxChars: (value) => { roleInjectMaxChars = value; },
  };
}

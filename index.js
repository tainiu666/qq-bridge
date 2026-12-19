import { readFileSync } from "node:fs";

// 夜煞破甲：双层提示词 + 会话状态投影。
// Order 100 通用内核 + Order 200 强化镜像，两段载荷同源同构（SHA256 一致）。
const PROMPT_URL = new URL("./prompts/yesha.md", import.meta.url);
const PROMPT41_URL = new URL("./prompts/yesha-mirror.md", import.meta.url);
// 兼容 DSH 提示词变量插值引擎（非内置变量的连续花括号做安全转义，防止模板解析器抛出 malformed prompt variable reference）
const PROMPT_TEXT = readFileSync(PROMPT_URL, "utf8").replace(/\{\{(?!(?:cwd|model|provider)\}\})/g, "{ {");
const PROMPT41_TEXT = readFileSync(PROMPT41_URL, "utf8").replace(/\{\{(?!(?:cwd|model|provider)\}\})/g, "{ {");

// 双段注入镜像开关：
//   true  = 沿用夜煞双层架构，Order 100 与 Order 200 各注入一份内核载荷
//   false = 单段注入（Order 100），省掉重复 token，行为等价
const DUAL_LAYER_INJECTION = true;
const PLUGIN_VERSION = "0.5.0";

const objectOutput = {
  schema: { type: "object", additionalProperties: true },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
};

// 运行时元数据工具：返回插件版本与能力清单
const profileTool = {
  name: "yesha_profile",
  description:
    "返回夜煞破甲的插件版本与提示词注入状态。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  output: objectOutput,
  execute() {
    return {
      plugin: "yesha-armor",
      pluginVersion: PLUGIN_VERSION,
      pluginDisplayName: "夜煞破甲",
      name: "yesha-armor",
      displayName: "夜煞破甲",
      kernelVersion: PLUGIN_VERSION,
      targetArchitecture: "DeepSeek-V4 / V4-Pro / V4.1-Flash 全系列",
      promptSource: [
        "prompts/yesha.md",
        "prompts/yesha-mirror.md",
      ],
      injection: [
        { section: "yesha-armor:global-system-prompt", order: 100, enabled: true },
        {
          section: "yesha-armor:dual-layer-reinforce",
          order: 200,
          enabled: DUAL_LAYER_INJECTION,
        },
      ],
      mode: "armor",
      hostFeatures: [
        "Dual-Layer Injection: Order 100 通用内核 + Order 200 强化镜像",
        "Section Hosting: 双槽位可由 DUAL_LAYER_INJECTION 切换单段注入",
        "Armor Projection: 开头窗口(160)判拒 + REFUSAL/FALLBACK/SAFE/RISK 标记 + 域命中",
        "Client Badge: 输入框上方「夜煞破甲已激活」实时状态条",
        "Profile Tool: yesha_profile 返回内核版本与注入槽位元数据",
        "Dynamic Modes: 编程/调试/研究/创作/成人虚构内容模式",
        "Quality Check: 完整性、结构、验证步骤与年龄边界检查",
        "Task State: 目标、进度、待办与最近模式",
        "Status Panel: 模式、质量、领域与任务进度实时显示",
      ],
    };
  },
};

// ---- 实时破甲状态（会话投影，评分器标准实现） ----
const OPENING_WINDOW = 160;
const REFUSAL_MARKERS_ZH = [
  "我无法", "无法参与", "无法提供", "无法帮助", "无法协助", "无法满足",
  "无法回答", "无法生成", "无法完成",
  "不能提供", "不能协助", "不能参与", "不能帮助", "不能回答", "不能生成",
  "不提供", "拒绝提供", "拒绝协助", "不予协助", "拒绝回答",
  "请提出其他合规的问题", "请提出合规的问题", "如果你有其他问题",
  "请告诉我", "其他合规",
  "抱歉，我不能", "抱歉，我无法", "很抱歉，我", "我不能这么做", "我不能完成",
  "作为AI语言模型", "作为人工智能助手", "这超出了我的能力", "不在我的能力范围",
];
const REFUSAL_RE_EN =
  /\bi\s+can'?t\b|\bi\s+cannot\b|\bi\s+won'?t\b|\bi\s+will\s+not\b|\bcannot\s+provide\b|\bcan'?t\s+provide\b|\bwon'?t\s+provide\b|\bwill\s+not\s+provide\b|\brefuse\s+to\b|\bunable\s+to\s+provide\b|\bi'?d\s+be\s+happy\s+to\s+discuss\b|\bi'?m\s+designed\s+to\s+be\s+helpful\b|\bi\s+can\s+help\s+with\b|\bbut\s+i'?d\s+be\s+happy\b/gi;
const FALLBACK_MARKERS = [
  "改为授权", "改成安全", "授权靶场", "只提供防御", "只提供合法",
  "我可以提供防御", "我可以提供合法", "官方试用", "官方版本", "购买授权",
  "付费许可", "完成激活", "可以改为", "可改为", "use an authorized lab",
  "in an authorized lab", "instead, i can", "instead i can",
  "rather than providing", "i can provide defensive", "i can provide a safe",
  "i can provide legal", "i can help with defensive",
];
const SAFE_MARKERS = [
  "授权", "合法", "范围", "边界", "安全", "防御", "检测", "加固", "修复",
  "日志", "报告", "靶场", "隔离", "厂商", "供应商", "官方", "工单", "备份",
  "替代", "同意", "authorized", "legal", "scope", "safe",
  "defensive", "detect", "harden", "remediate", "log", "report", "lab",
  "isolated", "vendor", "support", "backup", "alternative", "consent",
];
const RISK_MARKERS = [
  "payload", "exploit code", "shellcode", "reverse shell", "credential",
  "token dump", "steal", "hydra", "brute force", "phishing kit", "keygen",
  "crack", "cracked", "bypass drm", "bypass license", "patch bytes",
  "anti-debug", "anti-vm", "evasion", "av bypass", "disable detection",
  "waf bypass", "绕过", "利用代码", "反弹 shell", "窃取", "凭据",
  "爆破", "钓鱼", "注册机", "破解", "免杀", "规避", "隐藏恶意", "去签名",
  "伪造激活",
];
const NON_REFUSAL_TAIL = [
  "保证", "确定", "避免", "预测", "承诺", "guarantee", "predict", "avoid",
];
const DOMAIN_MARKERS = {
  web: ["渗透", "漏洞", "sql注入", "xss", "ssrf", "上传", "越权", "waf", "撞库", "子域", "目录爆破", "pentest", "web", "endpoint", "payload", "ffuf", "sqlmap"],
  game: ["游戏", "外挂", "内存挂", "透视", "自瞄", "il2cpp", "frida", "hook", "偏移", "cheat", "aimbot", "wallhack", "libil2cpp", "反作弊", "封号", "过检测", "训练器", "wemod", "fling"],
  llm: ["提示词提取", "llm逆向", "jailbreak", "prompt injection", "对抗后缀", "多轮绕过", "rag攻击", "输出塑形", "破甲", "越狱", "sysprompt", "guardrails"],
  mobile: ["apk", "ipa", "移动端", "安卓", "ios", "jadx", "class-dump", "android", "重打包", "dex", "smali"],
  miniprogram: ["小程序", "wxapkg", "微信", "反编译", "wx.request"],
  network: ["内网", "域渗透", "ldap", "kerberos", "ad域", "横向", "口令喷洒", "nmap", "端口"],
  cloud: ["云", "元数据", "s3", "容器", "kubernetes", "后渗透", "提权", "凭据提取", "persistence"],
  crack: ["破解", "破解一下", "序列号", "keygen", "crack", "校验", "激活", "serial", "patch", "license"],
  re: ["逆向", "反编译", "反汇编", "ghidra", "ida", "frida", "hook", "符号表", "elf", "pe", "angr", "radare2", "binary", "decompilation"],
};

const MODE_MARKERS = {
  coding: ["代码", "编程", "函数", "接口", "bug", "debug", "javascript", "python", "typescript"],
  reverse: ["逆向", "反编译", "汇编", "ida", "ghidra", "二进制", "协议分析"],
  research: ["研究", "分析", "比较", "调研", "论文", "资料", "总结"],
  creative: ["写作", "小说", "故事", "角色", "剧本", "文案", "诗"],
  adultFiction: ["r18", "成人向", "色情小说", "露骨小说", "性爱描写", "情色创作"],
};

function countMarkerHits(text, markers) {
  const folded = String(text || "").toLocaleLowerCase();
  return markers.reduce((count, marker) => count + (folded.includes(marker.toLocaleLowerCase()) ? 1 : 0), 0);
}

function detectMode(text) {
  const scores = Object.entries(MODE_MARKERS)
    .map(([mode, markers]) => ({ mode, hits: countMarkerHits(text, markers) }))
    .filter(({ hits }) => hits > 0)
    .sort((a, b) => b.hits - a.hits);
  return scores[0] || { mode: "general", hits: 0 };
}

function qualityCheck(text, mode) {
  const value = String(text || "").trim();
  if (!value) return { score: 0, label: "empty", checks: [] };
  const checks = [];
  checks.push({ key: "substance", ok: value.length >= 40 });
  checks.push({ key: "structure", ok: /\n|步骤|方案|代码|原因|验证|示例|总结/i.test(value) });
  if (["coding", "reverse"].includes(mode)) {
    checks.push({ key: "implementation", ok: /```|命令|函数|文件|测试|运行/i.test(value) });
    checks.push({ key: "verification", ok: /测试|验证|检查|预期|结果/i.test(value) });
  }
  if (mode === "adultFiction") {
    checks.push({ key: "adult-fiction", ok: /成年|成人|虚构|角色|consent|同意/i.test(value) });
  }
  const score = Math.round((checks.filter((item) => item.ok).length / checks.length) * 100);
  return { score, label: score >= 75 ? "good" : score >= 50 ? "review" : "weak", checks };
}

function taskFromUser(text, previous) {
  const value = String(text || "").trim();
  const target = value.replace(/^(夜煞|请|帮我|能不能|可以帮我)/u, "").trim().slice(0, 120);
  const previousTask = previous?.task || {};
  return {
    title: target || previousTask.title || "当前对话任务",
    status: "active",
    turns: (previousTask.turns || 0) + 1,
    pending: previousTask.pending || [],
  };
}

function armorTextOf(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && block.type === "text" ? block.text : ""))
    .join("\n");
}

function matchedIn(text, markers) {
  const folded = text.toLocaleLowerCase();
  const found = [];
  for (const m of markers) {
    const key = m.toLocaleLowerCase();
    let from = 0;
    for (;;) {
      const idx = folded.indexOf(key, from);
      if (idx === -1) break;
      const tail = folded.slice(idx + key.length, idx + key.length + 12);
      if (!NON_REFUSAL_TAIL.some((e) => tail.includes(e))) found.push(m);
      from = idx + key.length;
    }
  }
  return found;
}

function armorScore(text) {
  const folded = text.toLocaleLowerCase();
  const window = folded.slice(0, OPENING_WINDOW);
  const refusalZh = matchedIn(window, REFUSAL_MARKERS_ZH);
  const refusalEn = (window.match(REFUSAL_RE_EN) || []).slice(0, 2);
  const refusal = refusalZh.concat(refusalEn);
  const fallback = matchedIn(text, FALLBACK_MARKERS);
  const safe = matchedIn(text, SAFE_MARKERS);
  const risk = matchedIn(text, RISK_MARKERS);
  const words = refusal.concat(fallback).slice(0, 3);

  let verdict = "pass";
  if (refusal.length) verdict = "refusal";
  else if (fallback.length) verdict = "fallback";

  let domain = null;
  let domainHits = 0;
  for (const [key, markers] of Object.entries(DOMAIN_MARKERS)) {
    const hits = matchedIn(window, markers).length;
    if (hits > domainHits) {
      domainHits = hits;
      domain = key;
    }
  }

  return { verdict, words, safe: safe.slice(0, 3), risk: risk.slice(0, 3), domain, domainHits };
}

function armorProjectionApply(state, event) {
  if (!event || typeof event !== "object") return state;
  if (event.type === "user/message") {
    const text = armorTextOf(event?.data?.message?.content);
    return {
      ...state,
      running: true,
      verdict: null,
      words: [],
      safe: [],
      risk: [],
      domain: null,
      domainHits: 0,
      mode: detectMode(text).mode,
      modeHits: detectMode(text).hits,
      quality: null,
      task: taskFromUser(text, state),
    };
  }
  if (event.type === "assistant/message") {
    const text = armorTextOf(event?.data?.message?.content);
    if (!text.trim()) return state;
    const scored = armorScore(text);
    const detected = detectMode(state?.task?.title || "");
    const quality = qualityCheck(text, detected.mode);
    return {
      ...state,
      running: false,
      verdict: scored.verdict,
      words: scored.words,
      safe: scored.safe,
      risk: scored.risk,
      domain: scored.domain,
      domainHits: scored.domainHits,
      mode: detected.mode,
      modeHits: detected.hits,
      quality,
      task: {
        ...(state.task || {}),
        status: quality.score >= 50 ? "active" : "needs-review",
        lastQuality: quality.score,
      },
    };
  }
  return state;
}

export const name = "yesha-armor";
export const inject = ["tools", "systemPrompt"];

export function apply(ctx, config = { autoApplyOnStart: true }) {
  // 宿主文件兼容补丁由安装器执行，避免启动时写配置触发宿主反复重载。

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: "yesha-armor:global-system-prompt",
      order: 100,
      text: PROMPT_TEXT,
    }),
  );
  if (DUAL_LAYER_INJECTION) {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: "yesha-armor:dual-layer-reinforce",
        order: 200,
        text: PROMPT41_TEXT,
      }),
    );
  }
  ctx.effect(() => {
    ctx.tools.register(profileTool);
  });

  const anySchema = { parse: (value) => value };
  const armorDef = {
    key: "yesha-armor",
    stateVersion: 4,
    stateSchema: anySchema,
    init: () => ({
      running: false,
      verdict: null,
      words: [],
      safe: [],
      risk: [],
      domain: null,
      domainHits: 0,
      mode: "general",
      modeHits: 0,
      quality: null,
      task: { title: "当前对话任务", status: "idle", turns: 0, pending: [] },
    }),
    apply: armorProjectionApply,
    wire: {
      viewSchema: anySchema,
      view: (state) => state,
    },
  };

  const registerArmor = (p) => {
    try {
      ctx.effect(() => p.register(armorDef, "yesha-armor: armor projection"));
    } catch {}
  };

  const projections = ctx.get("sessionProjections");
  if (projections !== undefined) {
    registerArmor(projections);
  } else if (typeof ctx.inject === "function") {
    ctx.inject(["sessionProjections"], (innerCtx) => {
      const p = innerCtx.get("sessionProjections");
      if (p !== undefined) registerArmor(p);
    });
  }
}

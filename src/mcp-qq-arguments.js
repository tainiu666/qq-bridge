// QQ MCP 工具入参标准化（纯函数、零依赖、可离线测试）。
//
// 从 mcp-snowluma-safe.js 抽出，集中处理三件事：
//   1. 参数别名归并（foldArgumentAliases）：等价参数只保留规范名；
//   2. 唤醒配置标准化（normalizeWakeArguments）：模式别名、关键词拆分、触发条件别名；
//   3. 注册期 schema 扩写与工具入参标准化入口（prepareToolInputSchema / normalizeToolArguments）。
//
// 约定：不读配置文件、不联网、不写状态、不修改入参对象，可被回归脚本直接 import。

/** 参数标准化失败（缺参、冲突、取值非法）。带定位字段，便于注册层输出可读错误。 */
export class ArgumentNormalizationError extends Error {
  constructor(message, { tool = '', parameter = '', fields = [], code = 'INVALID_ARGUMENT' } = {}) {
    super(message);
    this.name = 'ArgumentNormalizationError';
    this.tool = tool;
    this.parameter = parameter;
    this.fields = [...fields];
    this.code = code;
  }
}

/** 归一化会话 key（与桥接 canonicalKey 同口径：去掉前导零、校验正整数）。 */
export function canonicalKey(value) {
  const m = /^(group|private):(\d{1,20})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return '';
  return `${m[1]}:${id}`;
}

/** 空值判定：undefined / null / 纯空白字符串视为未提供；false 与 0 是合法取值。 */
export function isBlankArgumentValue(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** 只兼容已有的等价参数，不把消息里的空格解释成分条。 */
export const TOOL_ARGUMENT_ALIASES = {
  qq_send_message: { key: ['target'], messages: ['message', 'text', 'content'] },
  qq_get_message_detail: { key: ['target'] },
};

/** 唤醒触发条件里的别名（config.triggers 内部）。 */
export const WAKE_TRIGGER_ALIASES = {
  atMention: ['at'],
  nameMention: ['name'],
  keywords: ['keyword'],
  probability: ['prob'],
};

function cloneComparable(value) {
  if (Array.isArray(value)) return value.map(cloneComparable);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = cloneComparable(value[key]);
    return out;
  }
  if (typeof value === 'number' && Number.isNaN(value)) return { __nan__: true };
  return value;
}

function comparableArgumentValue(canonical, value) {
  if (canonical === 'key') {
    const normalized = canonicalKey(value);
    if (normalized) return normalized;
  }
  return cloneComparable(value);
}

function argumentValuesEqual(canonical, left, right) {
  if (Object.is(left, right)) return true;
  return JSON.stringify(comparableArgumentValue(canonical, left)) === JSON.stringify(comparableArgumentValue(canonical, right));
}

function locationPrefix(tool, path) {
  const where = [tool, path].filter(Boolean).join('.');
  return where ? `${where}：` : '';
}

/**
 * 归并一组等价参数到规范名。
 *
 * 语义：
 * - 空值（undefined/null/空串）视为未提供；false 与 0 当作有效取值保留；
 * - 规范名与别名同时出现且取值等价（key 按 canonicalKey 比较）时合并为规范名；
 * - 取值不等价时抛出 ArgumentNormalizationError，消息里给出工具/参数定位与冲突字段；
 * - 必填参数没有任何有效取值（包括只传了空值）时抛出缺参错误；
 * - 只返回新对象，不修改 args。
 *
 * @param {Record<string, unknown>} args
 * @param {Record<string, string[]>} aliases 规范名 -> 别名数组
 * @param {Set<string>|string[]} [required] 必填的规范名集合
 * @param {{ tool?: string, path?: string }} [options]
 * @returns {Record<string, unknown>}
 */
export function foldArgumentAliases(args, aliases = {}, required = new Set(), options = {}) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new ArgumentNormalizationError(`${locationPrefix(options.tool, options.path)}参数必须是对象`, {
      tool: options.tool || '',
      parameter: options.path || '',
      fields: [],
    });
  }
  if (aliases === null || aliases === undefined) aliases = {};
  const requiredSet = required instanceof Set ? required : new Set(required || []);
  const tool = options.tool || '';
  const path = options.path || '';
  const prefix = locationPrefix(tool, path);
  const fieldPath = (field) => (path ? `${path}.${field}` : field);
  const next = { ...args };

  for (const [canonical, rawAlternatives] of Object.entries(aliases)) {
    const alternatives = Array.isArray(rawAlternatives) ? rawAlternatives : [rawAlternatives];
    const fields = [canonical, ...alternatives];
    const supplied = fields.filter((field) => !isBlankArgumentValue(args[field]));

    if (!supplied.length) {
      // 空值占位不应透传给下游，也不应满足必填校验。
      for (const field of fields) delete next[field];
      if (requiredSet.has(canonical)) {
        const hadBlank = fields.some((field) => Object.prototype.hasOwnProperty.call(args, field));
        const hint = hadBlank ? '；收到了空值，请提供非空取值' : '';
        throw new ArgumentNormalizationError(
          `${prefix}缺少参数 ${canonical}（也可使用 ${alternatives.join('/')}）${hint}`,
          {
            tool,
            parameter: fieldPath(canonical),
            fields: fields.map(fieldPath),
            code: 'MISSING_ARGUMENT',
          },
        );
      }
      continue;
    }

    const firstField = supplied[0];
    const firstValue = args[firstField];
    const conflicting = supplied
      .slice(1)
      .filter((field) => !argumentValuesEqual(canonical, args[field], firstValue));
    if (conflicting.length) {
      const detail = `${firstField} 与 ${conflicting.join('/')} 的取值不一致`;
      throw new ArgumentNormalizationError(
        `${prefix}参数 ${canonical} 与其别名 ${alternatives.join('/')} 冲突，请只传一种写法（${detail}）`,
        {
          tool,
          parameter: fieldPath(canonical),
          fields: [firstField, ...conflicting].map(fieldPath),
          code: 'CONFLICTING_ARGUMENT',
        },
      );
    }

    const value = canonical === 'key' ? (canonicalKey(firstValue) || firstValue) : firstValue;
    next[canonical] = value;
    for (const field of alternatives) delete next[field];
  }
  return next;
}

/**
 * 标准化 qq_set_wake_config 的 config 参数。
 * 不修改入参；空值字段删除，false / 0 原样保留；别名冲突或取值非法时报带定位的错误。
 */
export function normalizeWakeArguments(config, options = {}) {
  const tool = options.tool || '';
  const prefix = locationPrefix(tool, 'config');
  if (config === undefined || config === null) return {};
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ArgumentNormalizationError(`${prefix}config 必须是对象`, {
      tool,
      parameter: 'config',
      fields: ['config'],
    });
  }
  const next = { ...config };
  if (Object.prototype.hasOwnProperty.call(next, 'mode')) {
    if (isBlankArgumentValue(next.mode)) {
      delete next.mode;
    } else {
      const mode = String(next.mode).trim().toLowerCase();
      if (['diving', 'silent', 'quiet', 'sleep', 'normal', '潜水', '安静', '正常'].includes(mode)) next.mode = 'diving';
      else if (['active', 'chat', 'talking', '活跃'].includes(mode)) next.mode = 'active';
      else {
        throw new ArgumentNormalizationError(`${prefix}mode 无效：请使用 diving（潜水/安静）或 active（活跃）`, {
          tool,
          parameter: 'config.mode',
          fields: ['mode'],
        });
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(next, 'triggers')) {
    if (isBlankArgumentValue(next.triggers)) {
      delete next.triggers;
    } else if (typeof next.triggers !== 'object' || Array.isArray(next.triggers)) {
      throw new ArgumentNormalizationError(`${prefix}triggers 必须是对象`, {
        tool,
        parameter: 'config.triggers',
        fields: ['triggers'],
      });
    } else {
      const triggers = { ...next.triggers };
      for (const field of ['keywords', 'keyword']) {
        if (triggers[field] === undefined) continue;
        if (isBlankArgumentValue(triggers[field])) {
          delete triggers[field];
          continue;
        }
        if (typeof triggers[field] === 'boolean') {
          throw new ArgumentNormalizationError(
            `${prefix}keyword/keywords 需要关键词字符串或数组；不能用布尔值开启，保留原关键词时请省略该字段`,
            {
              tool,
              parameter: `config.triggers.${field}`,
              fields: [field],
            },
          );
        }
        const raw = triggers[field];
        if (!Array.isArray(raw) && typeof raw !== 'string') {
          throw new ArgumentNormalizationError(`${prefix}keyword/keywords 需要关键词字符串或数组`, {
            tool,
            parameter: `config.triggers.${field}`,
            fields: [field],
          });
        }
        triggers[field] = (Array.isArray(raw) ? raw : raw.split(/[,，、\s]+/))
          .filter((value) => !isBlankArgumentValue(value))
          .map((value) => String(value).trim())
          .filter(Boolean);
      }
      next.triggers = foldArgumentAliases(triggers, WAKE_TRIGGER_ALIASES, new Set(), {
        tool,
        path: 'config.triggers',
      });
    }
  }
  return next;
}

/**
 * 注册期扩写 schema：规范名保留原名与原描述但改为可选（是否必填由 required 集合交给归并层判定），
 * 并补充别名键。已有别名 schema（例如 triggers 里需要兼容布尔值的 keyword）原样保留。
 *
 * @param {Record<string, any>} schema zod shape（鸭子类型：optional/isOptional/describe）
 * @param {Record<string, string[]>} aliases
 * @param {string} [toolName]
 * @returns {{ shape: Record<string, any>, required: Set<string>, aliases: Record<string, string[]> }}
 */
export function prepareToolInputSchema(schema, aliases = {}, toolName = '') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new TypeError(`${toolName ? `${toolName}：` : ''}参数 schema 必须是对象`);
  }
  const shape = { ...schema };
  const required = new Set();
  const aliasMap = aliases || {};
  for (const [canonical, rawAlternatives] of Object.entries(aliasMap)) {
    const original = schema[canonical];
    if (!original || typeof original !== 'object') {
      throw new Error(`${toolName ? `${toolName}：` : ''}别名配置引用了未声明的参数 ${canonical}`);
    }
    const optional = typeof original.isOptional === 'function' ? original.isOptional() : false;
    if (!optional) required.add(canonical);
    if (typeof original.optional === 'function') shape[canonical] = original.optional();
    const alternatives = Array.isArray(rawAlternatives) ? rawAlternatives : [rawAlternatives];
    for (const alias of alternatives) {
      if (!alias || alias === canonical) continue;
      if (Object.prototype.hasOwnProperty.call(shape, alias)) continue;
      if (typeof original.optional !== 'function' || typeof original.describe !== 'function') {
        throw new Error(`${toolName ? `${toolName}：` : ''}参数 ${canonical} 无法派生别名 ${alias}`);
      }
      shape[alias] = original.optional().describe(`${canonical} 的别名；请只使用一种写法`);
    }
  }
  return { shape, required, aliases: aliasMap };
}

/**
 * 工具体入参标准化入口：按工具名套用别名表 + 必填判定 + 该工具特有的配置归一化。
 * 不修改入参；未知工具仅做浅拷贝，保持既有协议行为。
 */
export function normalizeToolArguments(toolName, args, options = {}) {
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    throw new ArgumentNormalizationError(`${toolName ? `${toolName}：` : ''}参数必须是对象`, {
      tool: toolName || '',
      parameter: '',
      fields: [],
    });
  }
  const aliases = options.aliases ?? TOOL_ARGUMENT_ALIASES[toolName] ?? {};
  let required = options.required instanceof Set ? options.required : new Set(options.required || []);
  if (!required.size && options.schema) {
    required = prepareToolInputSchema(options.schema, aliases, toolName).required;
  }
  const normalized = foldArgumentAliases(args ?? {}, aliases, required, { ...options, tool: toolName || '' });
  // 顶层 key 统一口径：空值删除，合法 key（group:/private:）去掉前导零，非法写法保持原样交给下游/守卫判定。
  if (Object.prototype.hasOwnProperty.call(normalized, 'key')) {
    if (isBlankArgumentValue(normalized.key)) {
      delete normalized.key;
    } else {
      const canonical = canonicalKey(normalized.key);
      if (canonical) normalized.key = canonical;
    }
  }
  if (toolName === 'qq_set_wake_config' && Object.prototype.hasOwnProperty.call(normalized, 'config')) {
    if (isBlankArgumentValue(normalized.config)) {
      delete normalized.config;
    } else if (typeof normalized.config !== 'object' || Array.isArray(normalized.config)) {
      throw new ArgumentNormalizationError(`${toolName}.config：config 必须是对象`, {
        tool: toolName,
        parameter: 'config',
        fields: ['config'],
      });
    } else {
      normalized.config = normalizeWakeArguments(normalized.config, { tool: toolName });
    }
  }
  return normalized;
}

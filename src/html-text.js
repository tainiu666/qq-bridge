// 纯函数 HTML 文本工具：从搜索结果 / 页面摘要里提取可读文本。
// 不依赖任何第三方包，供 cn-search、lookup、web-browse 等共用。

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  '#39': "'",
};

/** 解码数字实体（十进制 / 十六进制）和常见命名实体；未知实体原样保留。 */
export function decodeEntities(input) {
  const html = String(input ?? '');
  let out = html.replace(/&#(x[0-9a-f]+|\d+);/gi, (match, body) => {
    const hex = body[0] === 'x' || body[0] === 'X';
    const code = parseInt(hex ? body.slice(1) : body, hex ? 16 : 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
    if (code >= 0xd800 && code <= 0xdfff) return match;
    return String.fromCodePoint(code);
  });
  out = out.replace(/&(#39|[a-z][a-z0-9]*);/gi, (match, name) => {
    const value = NAMED_ENTITIES[name.toLowerCase()];
    return value === undefined ? match : value;
  });
  // 替换落单的 UTF-16 代理项，避免下游字符串处理异常。
  return out.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/** 去 script/style 块、去标签、解码实体、压缩空白并 trim。 */
export function stripTags(input) {
  let html = String(input ?? '');
  html = html.replace(/<!--[\s\S]*?-->/g, ' ');
  html = html.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  html = html.replace(/<[^>]*>/g, ' ');
  html = decodeEntities(html);
  return html.replace(/\s+/g, ' ').trim();
}

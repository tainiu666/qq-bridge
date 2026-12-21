const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

// 只接受相对 .wav 路径：允许 ../ 批次/0.wav，拒绝绝对路径、URL、盘符、反斜杠、控制字符和空段。
function audioSrc(path) {
  if (typeof path !== 'string' || path.length === 0) throw new TypeError('音频路径必须是非空字符串');
  if (/[\u0000-\u001f\u007f\\:]/.test(path)) throw new Error('拒绝危险音频路径');
  if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path)) throw new Error('拒绝危险音频路径');
  if (/[?#]/.test(path) || /%(?:2e|2f|5c)/i.test(path)) throw new Error('拒绝危险音频路径');
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.')) throw new Error('拒绝危险音频路径');
  if (!/^.+\.wav$/i.test(parts.at(-1)) || parts.at(-1) === '..') throw new Error('音频路径必须是 .wav 文件');
  let encoded;
  try {
    encoded = parts.map((part) => (part === '..' ? '..' : encodeURIComponent(part))).join('/');
  } catch {
    throw new Error('音频路径编码失败');
  }
  return escapeHtml(encoded);
}

const LABELS = ['原版', '重选参考', '联合调参'];

export function jointListen(groups) {
  if (!Array.isArray(groups)) throw new TypeError('groups 必须是数组');
  const sections = groups.map((group) => {
    if (!group || typeof group !== 'object' || typeof group.title !== 'string' || !Array.isArray(group.rows)) {
      throw new TypeError('每个分组必须包含 title 和 rows');
    }
    const rows = group.rows.map((row) => {
      if (!row || typeof row !== 'object' || typeof row.text !== 'string') throw new TypeError('每行必须包含 text');
      const tracks = LABELS.map((label, index) => {
        const path = [row.original, row.reference, row.tuned][index];
        return `<figure><figcaption>${label}</figcaption><audio controls preload="metadata" src="${audioSrc(path)}"></audio></figure>`;
      }).join('');
      return `<li class="row"><p class="sentence">${escapeHtml(row.text)}</p><div class="tracks">${tracks}</div></li>`;
    }).join('\n');
    return `<section><h2>${escapeHtml(group.title)}</h2><ol>${rows}</ol></section>`;
  }).join('\n');

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>联合试听</title>',
    '<style>',
    ':root{color-scheme:light dark}',
    'body{margin:0 auto;padding:24px;max-width:1100px;font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif}',
    'h1{font-size:22px;margin:0 0 20px}',
    'h2{font-size:17px;margin:24px 0 10px}',
    'ol{list-style:none;margin:0;padding:0}',
    'li{border-top:1px solid #8884;padding:14px 0}',
    '.sentence{margin:0 0 10px;white-space:pre-wrap}',
    '.tracks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
    'figure{margin:0;display:flex;flex-direction:column;gap:6px}',
    'figcaption{font-weight:600}',
    'audio{width:100%}',
    '@media(max-width:640px){.tracks{grid-template-columns:1fr}}',
    '</style>',
    '</head>',
    '<body>',
    '<h1>联合试听</h1>',
    sections || '<p>暂无试听内容。</p>',
    '</body>',
    '</html>',
    ''
  ].join('\n');
}

const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studybrief-' + Date.now() + '.js', s);
// 1) 去掉开始报备的调用
const call = '    notifyStudyStartV2(key, reason);' + NL;
if (!s.includes(call)) { console.log('CALL_MISSING'); process.exit(1); }
s = s.replace(call, '');
console.log('start-call removed');
// 2) 整段替换 forwardStudyReportV2
const startMark = '  function forwardStudyReportV2(key, text) {';
const a = s.indexOf(startMark);
if (a < 0) { console.log('FN_MISSING'); process.exit(1); }
const b = s.indexOf(NL + '  }' + NL, a);
if (b < 0) { console.log('END_MISSING'); process.exit(1); }
const fn = [
  '  const STUDY_SITE_HINTS = [',
  "    ['B站', /bilibili|b\\s*站|哔哩/i],",
  "    ['抖音', /douyin|抖音/i],",
  "    ['贴吧', /tieba|贴吧/i],",
  "    ['微博', /weibo|微博/i],",
  "    ['知乎', /zhihu|知乎/i],",
  "    ['小红书', /xiaohongshu|小红书/i],",
  "    ['YouTube', /youtube|油管/i],",
  "    ['Steam', /steam/i],",
  "    ['TapTap', /taptap/i],",
  "    ['GitHub', /github/i],",
  "    ['百度', /baidu|百度/i],",
  '  ];',
  '',
  '  function studySitesV2(text) {',
  '    const t = String(text || \'\');',
  '    const out = [];',
  '    for (const [name, re] of STUDY_SITE_HINTS) {',
  '      if (re.test(t) && !out.includes(name)) out.push(name);',
  '    }',
  '    return out;',
  '  }',
  '',
  '  // [studyreport] 自习结束只报一句「去了哪儿」，正文只进笔记，不再贴给 owner',
  '  function forwardStudyReportV2(key, text) {',
  '    try {',
  "      if (!String(key || '').includes('#study')) return;",
  '      const body = String(text || \'\').trim();',
  '      if (!body) return;',
  '      const ownerQQ = Number(cfg.ownerQQ || 0);',
  '      if (!ownerQQ) return;',
  '      try {',
  "        const flat = body.replace(/\\s+/g, ' ');",
  "        appendStudyNote({ topic: flat.slice(0, 24), note: flat.slice(0, 400), source: 'selfstudy', key });",
  "        log('[studyreport] 已自动记笔记: ' + flat.slice(0, 40));",
  '      } catch (e) { log(\'[studyreport] 记笔记失败:\', e?.message ?? e); }',
  '      const sites = studySitesV2(body);',
  "      const line = sites.length ? '自习：今天在 ' + sites.slice(0, 3).join('、') + ' 逛了一圈' : '自习：今天又逛逛，记了点东西';",
  "      if (sites.length) sendToQQ('private:' + ownerQQ, line);",
  "      else log('[studyreport] 没认出站点，本轮不打扰 owner');",
  "      log('[studyreport] 报备: ' + line);",
  '    } catch (error) { log(\'[studyreport] 发送异常:\', error?.message ?? error); }',
  '  }',
].join(NL);
s = s.slice(0, a) + fn + s.slice(b + (NL + '  }' + NL).length);
fs.writeFileSync(p, s);
console.log('DONE');
const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyreport3-' + Date.now() + '.js', s);
let lines = s.split(NL);

if (lines.some((l) => l.includes('forwardStudyReportV2'))) { console.log('ALREADY study-report'); }
else {
  const idxReport = lines.findIndex((l) => l.includes('[reserved2] AI 内部输出（不自动转发）'));
  if (idxReport < 0) { console.log('MISS report-anchor'); }
  else {
    lines.splice(idxReport + 1, 0, '                  forwardStudyReportV2(key, plain);');
    console.log('INSERTED report-call at ' + (idxReport + 2));
  }
  const idxWake = lines.findIndex((l) => l.includes('[reserved2] 唤醒 '));
  if (idxWake < 0) { console.log('MISS wake-anchor'); }
  else {
    lines.splice(idxWake + 1, 0, '    notifyStudyStartV2(key, reason);');
    console.log('INSERTED start-call at ' + (idxWake + 2));
  }
  const idxFn = lines.findIndex((l) => l.includes('function defaultCookiesFileFor(rawUrl) {'));
  if (idxFn < 0) { console.log('MISS fn-anchor'); }
  else {
    const fn = [
      '  // [studyreport] 自习开始/结束的私聊报备（不依赖模型是否听话）',
      '  function notifyStudyStartV2(key, reason) {',
      "    try {",
      "      if (!String(reason || '').startsWith('selfstudy')) return;",
      '      const ownerQQ = Number(cfg.ownerQQ || 0);',
      '      if (!ownerQQ) return;',
      "      bot.sendPrivateMessage(ownerQQ, '自习时间到了，我去刷一圈看看今天有什么～').catch(() => {});",
      '    } catch {}',
      '  }',
      '',
      '  function forwardStudyReportV2(key, text) {',
      '    try {',
      "      if (!String(key || '').includes('#study')) return;",
      '      const body = String(text || \'\').trim();'.replace("\\\\'", "'"),
      '      if (!body) return;',
      '      const ownerQQ = Number(cfg.ownerQQ || 0);',
      '      if (!ownerQQ) return;',
      "      const cut = body.length > 500 ? body.slice(0, 500) + '…' : body;",
      "      bot.sendPrivateMessage(ownerQQ, '自习汇报：' + cut).catch(() => {});",
      '    } catch {}',
      '  }',
      '',
    ];
    lines.splice(idxFn, 0, ...fn);
    console.log('INSERTED fns at ' + (idxFn + 1));
  }
  s = lines.join(NL);
  fs.writeFileSync(p, s);
}
console.log('DONE');
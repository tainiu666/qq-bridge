// 反查干跑探针（不发 QQ）。参数可以是公网图片直链，也可以是本地文件路径。
// 用法：node scripts/probe-lookup.mjs [url或路径 ...]
import { imageLookup } from '../src/lookup.js';

const preset = [
  'https://upload.wikimedia.org/wikipedia/commons/thumb/4/47/PNG_transparency_demonstration_1.png/280px-PNG_transparency_demonstration_1.png',
  'refs/1769.png'
];
const items = process.argv.slice(2).length ? process.argv.slice(2) : preset;
let bad = 0;
for (const item of items) {
  const isUrl = /^https?:\/\//i.test(item);
  console.log('──────────────────────────────────────');
  console.log((isUrl ? 'URL  ' : '本地 ') + item);
  const t = Date.now();
  try {
    const r = await imageLookup(isUrl ? { url: item } : { filePath: item });
    const vd = r.verdict || {};
    const ok = Boolean(r.ok);
    if (!ok) bad += 1;
    console.log('结果   : ' + (r.status || (ok ? 'OK' : '失败')) + '   用时 ' + (r.totalMs || Date.now() - t) + 'ms');
    console.log('结论   : ' + (vd.name || '(没认出人)') + '   kind=' + (vd.kind || '-') + '   confidence=' + (vd.confidence ?? '-') + '   handle=' + (vd.handle || '-'));
    console.log('识别   : ' + (r.identifiedAs || vd.works || '-'));
    console.log('投票   : ' + ((r.topNames || []).map((n) => n.name + '(' + n.hits + ')').join('、') || '-'));
    console.log('来源站 : ' + ((r.sites || []).slice(0, 4).map((s) => s.domain).join('、') || '-') + '  共 ' + (r.sites || []).length);
    console.log('各源   : ' + ((r.attempts || []).map((a) => a.source + ':' + a.status + (a.error ? '(' + String(a.error).slice(0, 40) + ')' : '')).join(' / ') || '-'));
    if (r.error) console.log('错误   : ' + r.error);
  } catch (error) {
    bad += 1;
    console.log('异常   : ' + String(error?.message ?? error).slice(0, 200));
  }
}
console.log('══════════════════════════════════════');
console.log('共 ' + items.length + ' 条，失败 ' + bad + ' 条');
process.exitCode = bad ? 1 : 0;

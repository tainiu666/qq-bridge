import fs from 'node:fs';
import path from 'node:path';
const RC = await import('file:///E:/qq-bridge/src/role-card.js');
const DIR = 'E:/qq-bridge/roles';
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.md') && f !== 'README.md');
for (const f of files) {
  const t = fs.readFileSync(path.join(DIR, f), 'utf8');
  const stats = RC.roleCharStats(t);
  const untagged = RC.parseRoleSections(t).filter((x) => x.mode === 'all').map((x) => x.lines.join(String.fromCharCode(10))).join(String.fromCharCode(10));
  const w = [];
  if (RC.GEN1_ROLE_LINE_RE.test(untagged)) w.push('GEN1_CMD');
  if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) w.push('SPACE_SPLIT');
  console.log(f.padEnd(18) + ' total=' + String(stats.total).padEnd(6) + ' v1=' + String(stats.v1).padEnd(6) + ' v2=' + String(stats.v2).padEnd(6) + ' tags(v1only/v2only)=' + stats.v1Only + '/' + stats.v2Only + '  WARN=' + (w.length ? w.join(',') : 'NONE'));
}
const m = fs.readFileSync(DIR + '/小鲸鱼-微骚.md', 'utf8');
const v2 = RC.selectRoleText(m, 'v2');
const i = v2.indexOf('七、回复示例');
console.log('--- v2 注入版示例节头部 ---');
console.log(v2.slice(i, i + 260));

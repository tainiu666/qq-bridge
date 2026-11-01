import fs from 'node:fs';
import path from 'node:path';
const RC = await import('file:///E:/qq-bridge/src/role-card.js');
const DIR = 'E:/qq-bridge/roles';
const SP = /[\u4e00-\u9fff][ \t\u3000]+[\u4e00-\u9fff]/;
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.md') && x !== 'README.md')) {
  const t = fs.readFileSync(path.join(DIR, f), 'utf8');
  const st = RC.roleCharStats(t);
  const secs = RC.parseRoleSections(t).filter((x) => x.mode === 'all');
  const lines = secs.flatMap((x) => x.lines);
  const g1 = lines.filter((l) => RC.GEN1_ROLE_LINE_RE.test(l));
  const ex = secs.filter((x) => /回复示例/.test(String(x.heading ?? ''))).flatMap((x) => x.lines.slice(1));
  const sp = ex.filter((l) => SP.test(l));
  console.log('--- ' + f + ' total=' + st.total + ' v1=' + st.v1 + ' v2=' + st.v2);
  if (g1.length) console.log('   GEN1: ' + g1.map((l) => l.trim().slice(0, 60)).join(' | '));
  if (sp.length) console.log('   SPACE: ' + sp.map((l) => l.trim().slice(0, 60)).join(' | '));
  if (!g1.length && !sp.length) console.log('   CLEAN');
}

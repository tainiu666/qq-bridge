
import fs from 'node:fs';
import path from 'node:path';
import { selectRoleText } from 'file:///E:/qq-bridge/src/role-card.js';
import { truncateText } from 'file:///E:/qq-bridge/src/md-to-plain.js';
const ROLES_DIR = 'E:/qq-bridge/roles';
let MAX = 6000;
try { MAX = Number(JSON.parse(fs.readFileSync('E:/qq-bridge/config.json','utf8'))?.role?.maxInjectChars) || 6000; } catch {}
function sanitize(n){return String(n??'').replace(/[^\w\u4e00-\u9fff-]/g,'');}
function roleCardByName(name, mode){
  try{
    const safeName = sanitize(String(name||''));
    if(!safeName || safeName.includes('..')) return '';
    const file = path.join(ROLES_DIR, safeName+'.md');
    const resolved = path.resolve(file);
    if(!resolved.startsWith(path.resolve(ROLES_DIR)+path.sep)) return '';
    if(!fs.existsSync(resolved)) return '';
    const selected = selectRoleText(fs.readFileSync(resolved,'utf8'), mode);
    if(!selected) return '';
    return selected.length > MAX ? truncateText(selected, MAX) : selected;
  }catch(e){return 'ERR:'+e.message;}
}
const cases = [['小鲸鱼-微骚','v2'],['小鲸鱼-微骚','v1'],['肉便器','v2'],['小鲸鱼','v2']];
for(const [n,m] of cases){
  const c = roleCardByName(n,m);
  console.log(n, m, 'len='+c.length, 'has称呼纪律='+c.includes('称呼纪律'), 'head='+JSON.stringify(c.slice(0,24)));
}
const bad = roleCardByName('../etc/passwd','v2');
console.log('traversal_blocked_len=', bad.length);

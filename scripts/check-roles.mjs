
import fs from 'node:fs';
import { selectRoleText, parseRoleSections } from 'file:///E:/qq-bridge/src/role-card.js';
const raw = fs.readFileSync('E:/qq-bridge/roles/小鲸鱼-微骚.md','utf8');
const v2 = selectRoleText(raw,'v2'), v1 = selectRoleText(raw,'v1');
console.log('raw_len', raw.length, 'v2_len', v2.length, 'v1_len', v1.length);
console.log('v2_has_称呼纪律', v2.includes('称呼纪律'), 'v1_has_称呼纪律', v1.includes('称呼纪律'));
console.log('v2_head', JSON.stringify(v2.slice(0,80)));
const meat = fs.readFileSync('E:/qq-bridge/roles/肉便器.md','utf8');
console.log('肉便器 v2_len', selectRoleText(meat,'v2').length);

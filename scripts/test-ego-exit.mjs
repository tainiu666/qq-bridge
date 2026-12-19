import assert from 'node:assert/strict';
import { runEgo } from '../src/x-tweet-ego.js';

// process.execPath + 参数 nodejs 会让 Node 以非零退出（找不到模块），用来验证失败不再被当成功
const r = await runEgo(process.execPath, '', 15000);
assert.equal(r.ok, false, '非零退出必须 ok=false');
assert.notEqual(r.code, 0);
assert.match(r.err, /ego 异常退出/);
console.log('✓ ego 非零退出正确上报失败');

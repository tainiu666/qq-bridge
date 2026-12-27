// node scripts/patch-snowluma-receipt.mjs <SnowLuma/index.mjs> [--apply|--restore]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const [, , file, mode = '--check'] = process.argv;
assert.ok(file && path.basename(file) === 'index.mjs');
assert.ok(['--check', '--apply', '--restore'].includes(mode));
const target = fs.realpathSync(file);
const original = fs.readFileSync(target, 'utf8');
const anchor = 'const seq = response.groupSequence ?? 0;';
const marker = 'group receipt diagnostics v1';
const insertion = `
		try {
			log$27.debug("group receipt diagnostics v1: result=%s sequencePresent=%s reviewResult=%s serverType=%s serverCode=%s errorPresent=%s serverMessagePresent=%s responseBytes=%d",
				response.result, seq > 0, response.reviewResult, response.serverResult?.type ?? null,
				response.serverResult?.code ?? null, Boolean(response.errMsg), Boolean(response.serverResult?.message), result.responseData.length);
		} catch {}
`.trimEnd();
function patch(source) {
  assert.equal(source.split(anchor).length, 2, 'Unexpected group receipt decoder');
  assert.ok(source.includes('log$27.warn("group message delivery unconfirmed:'));
  assert.ok(!source.includes(marker));
  return source.replace(anchor, () => anchor + insertion);
}
const backup = target + '.bak-receipt-' + process.versions.node.split('.')[0] + '-' +
  (await import('node:crypto')).createHash('sha256').update(original.replace(anchor + insertion, anchor)).digest('hex').slice(0, 16);
if (original.includes(marker) && mode !== '--restore') {
  assert.ok(original.includes(anchor + insertion));
  console.log('Already patched');
} else {
  const restoring = mode === '--restore';
  const next = restoring ? fs.readFileSync(backup, 'utf8') : patch(original);
  if (restoring) assert.ok(patch(next) === original, 'Refusing to overwrite unrelated changes');
  const probe = new Function('log$27', 'response', 'result', anchor + insertion + '\nreturn seq;');
  for (const seq of [null, 77]) {
    const records = [];
    const response = { result: 0, groupSequence: seq, reviewResult: 2, errMsg: 'PRIVATE',
      serverResult: { type: 1, code: 42, message: 'PRIVATE' } };
    assert.equal(probe({ debug: (...args) => records.push(args) }, response, { responseData: Buffer.alloc(18) }), seq ?? 0);
    assert.deepEqual(records[0].slice(1), [0, !!seq, 2, 1, 42, true, true, 18]);
    assert.ok(!JSON.stringify(records).includes('PRIVATE'));
  }
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: next });
  console.log('Verified syntax, branch and log fields');
  if (mode !== '--check') {
    if (!restoring && !fs.existsSync(backup)) fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
    assert.ok(fs.readFileSync(backup, 'utf8') === (restoring ? next : original));
    const staged = target + '.receipt-' + process.pid;
    fs.writeFileSync(staged, next, { flag: 'wx' });
    try {
      assert.ok(fs.readFileSync(target, 'utf8') === original);
      fs.renameSync(staged, target);
    } finally { if (fs.existsSync(staged)) fs.unlinkSync(staged); }
    console.log(mode, backup);
  }
}

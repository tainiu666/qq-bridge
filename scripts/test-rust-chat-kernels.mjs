import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// Each dispatch snapshot contains just its own standalone kernel.
for (const name of ['context', 'threads', 'history', 'receipts', 'keywords', 'topics']) {
  const path = 'native/chat-core/src/' + name + '.rs';
  if (!existsSync(path)) continue;
  test('Rust chat kernel: ' + name, t => {
    const base = resolve(existsSync('.dispatch-tmp') ? '.dispatch-tmp' : '.tmp');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'rust-chat-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const exe = join(dir, 'check' + (process.platform === 'win32' ? '.exe' : ''));
    const run = (binary, args) => spawnSync(binary, args, { windowsHide: true, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } });
    const build = run('rustc', ['--edition=2021', '--test', path, '-o', exe]);
    if (build.error?.code === 'ENOENT' && process.env.QQB_REQUIRE_RUST !== '1') return t.skip('rustc not installed');
    assert.equal(build.status, 0, build.stderr || String(build.error));
    const checked = run(exe, []);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /[1-9]\d* passed/);
  });
}

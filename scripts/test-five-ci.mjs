import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SERVICES, serviceReady } from './restart-all.mjs';

test('QQ startup uses exact process name, independent of account status', async () => {
  const qq = SERVICES.find(s => s.key === 'qq');
  const commands = [];
  const ready = await serviceReady(qq, {
    exe: 'fixture',
    execFileSync(_, args) { commands.push(args.at(-1)); return '0'; },
  });
  assert.equal(ready, false);
  assert.match(commands[0], /Get-Process -Name 'QQ'/);
  assert.doesNotMatch(commands[0], /Win32_Process|CommandLine/);
});

test('CI audit includes every npm test script once', () => {
  const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
  const scripts = JSON.parse(read('../package.json')).scripts;
  assert.match(read('../.github/workflows/ci.yml'), /^ +run: npm run test:audit\s*$/m);
  assert.match(scripts['test:audit'], /scripts\/test-audit\.mjs/);
  const manifest = read('./test-audit.mjs').split('const tests = [')[1].split('];')[0];
  const names = manifest.match(/test-[\w-]+\.mjs/g);
  for (const cmd of scripts.test.split('&&')) {
    const match = cmd.trim().match(/^node scripts\/(test-[\w-]+\.mjs)$/);
    assert.ok(match, cmd);
    assert.equal(names.filter(name => name === match[1]).length, 1, cmd);
  }
});

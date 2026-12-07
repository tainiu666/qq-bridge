import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { bridgeAlreadyRunning, isGuardNodeProcess, resolveGuardDshUrl, waitChildExit } from '../guard.mjs';

test('only the project guard or its legacy launcher matches a guard lock', () => {
  const root = 'E:\\qq repair';
  const matches = (commandLine, name = 'node.exe') => isGuardNodeProcess({ commandLine, name }, root);
  assert.equal(matches('node "E:\\qq repair\\guard.mjs"'), true);
  assert.equal(matches('node .\\guard.mjs'), true);
  assert.equal(matches('node E:\\another\\guard.mjs'), false);
  assert.equal(matches('node other.js --config guard.mjs'), false);
  assert.equal(matches('other.exe "E:\\qq repair\\guard.mjs"', 'other.exe'), false);
});

test('guard respects manual DSH endpoints, including configuration changed during discovery', async () => {
  const manual = { dsh: { autoDiscoverPort: false, baseUrl: 'http://127.0.0.1:7190' } };
  const write = () => assert.fail('manual mode must not rewrite configuration');
  const disabled = await resolveGuardDshUrl({ read: () => manual, discover: () => assert.fail('discovery disabled'), write });
  assert.deepEqual(disabled, { url: manual.dsh.baseUrl });
  let config = { dsh: { baseUrl: 'http://127.0.0.1:7191' } };
  const racing = await resolveGuardDshUrl({
    read: () => config,
    discover: async () => { config = manual; return 7192; },
    write,
  });
  assert.deepEqual(racing, disabled);
});

test('a live bridge lock wins even before the console starts listening', () => {
  for (const rawLock of ['42', '{"pid":42,"startedAt":123}']) {
    assert.equal(bridgeAlreadyRunning({
      rawLock, port: 4321, alive: (pid) => pid === 42, isBridge: (pid) => pid === 42,
      listening: () => assert.fail('the lock already establishes that the bridge is running'),
    }), true);
  }
});

test('a stale lock falls back to the configured console port', () => {
  const asked = [];
  const check = (port) => bridgeAlreadyRunning({
    rawLock: '{"pid":42}', port, alive: () => true, isBridge: () => false,
    listening: (value) => { asked.push(value); return value === 4321; },
  });
  assert.equal(check(4321), true);
  assert.equal(check(undefined), false);
  assert.equal(check(0), false);
  assert.deepEqual(asked, [4321, 3100]);
});

test('requesting termination is not proof of exit', async () => {
  const child = new EventEmitter();
  child.killed = true;
  assert.equal(await waitChildExit(child, 5), false);
  assert.equal(child.listenerCount('exit'), 0);
  const exiting = waitChildExit(child, 1000);
  child.emit('exit', 0, null);
  assert.equal(await exiting, true);
  assert.equal(child.listenerCount('exit'), 0);
  child.exitCode = 0;
  assert.equal(await waitChildExit(child), true);
});

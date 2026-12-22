import test from 'node:test';
import assert from 'node:assert/strict';
import { identityGate } from '../src/draw-gate.js';

const okIdentity = { available: true, verdict: 'KEEP', identity: 0.9, passed: true };

test('identityGate 对非法阈值 fail-closed', () => {
  for (const bad of [NaN, Infinity, -Infinity, -0.01, 1.01]) {
    const gate = identityGate(okIdentity, bad);
    assert.equal(gate.ok, false, `阈值 ${String(bad)} 应拒绝`);
    assert.match(gate.reason, /0\.\.1/);
  }
});

test('identityGate 合法阈值保持原行为', () => {
  assert.equal(identityGate(okIdentity, 0.8).ok, true);
  assert.equal(identityGate(okIdentity, 0.95).ok, false);
  assert.equal(identityGate(okIdentity, null).ok, true);
  assert.equal(identityGate(okIdentity, '').ok, true);
});

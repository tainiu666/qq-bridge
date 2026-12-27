// DSH 端点候选枚举离线回归：候选顺序、去重、harness 端口不被 node 挤掉。
import assert from 'node:assert/strict';
import { orderDshCandidateBaseUrls } from '../src/dsh-endpoint.js';

const base = orderDshCandidateBaseUrls({
  envUrl: 'http://127.0.0.1:1111',
  current: 'http://127.0.0.1:2222',
  harnessPorts: [3333, 4444],
  nodePorts: [5555, 6666],
});
assert.deepEqual(base, [
  'http://127.0.0.1:1111',
  'http://127.0.0.1:2222',
  'http://127.0.0.1:3333',
  'http://127.0.0.1:4444',
  'http://127.0.0.1:5555',
  'http://127.0.0.1:6666',
]);

// 去重：配置地址与 harness 端口重复时只出现一次
const dup = orderDshCandidateBaseUrls({
  envUrl: '',
  current: 'http://127.0.0.1:3333',
  harnessPorts: [3333, 4444],
  nodePorts: [],
});
assert.deepEqual(dup, ['http://127.0.0.1:3333', 'http://127.0.0.1:4444']);

// harness 端口整体优先于 node 端口，即使 node 端口很多
const many = orderDshCandidateBaseUrls({
  harnessPorts: [3333],
  nodePorts: Array.from({ length: 30 }, (_, i) => 10000 + i),
  limit: 5,
});
assert.deepEqual(many, [
  'http://127.0.0.1:3333',
  'http://127.0.0.1:10000',
  'http://127.0.0.1:10001',
  'http://127.0.0.1:10002',
  'http://127.0.0.1:10003',
]);

// 非法值被忽略
const bad = orderDshCandidateBaseUrls({ envUrl: 'not-a-url', current: '', harnessPorts: [-1], nodePorts: [] });
assert.deepEqual(bad, []);

console.log('✓ DSH 端点候选枚举回归通过');

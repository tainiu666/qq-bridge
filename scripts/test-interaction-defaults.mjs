import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1) 示例配置中的普通唤醒默认值
const example = JSON.parse(readFileSync(path.join(root, 'config.example.json'), 'utf8'));
const wake = example.socialV2.wake;
assert.equal(wake.maxWakePerMinute, 4, '示例 maxWakePerMinute 应为 4');
assert.equal(wake.maxWakePerHour, 60, '示例 maxWakePerHour 应为 60');
assert.equal(wake.batchWindowMs, 5000, '示例 batchWindowMs 应为 5000');
assert.equal(wake.noActionLimit, 3, '未涉及的普通唤醒字段保持');
assert.equal(wake.maxWakeConfigReminders, 1, '未涉及的普通唤醒字段保持');

// 2) 最小 DOM 桩加载真实控制台脚本（离线，不触网、不读真实状态）
const elements = new Map();
function el(id) {
  if (!elements.has(id)) {
    elements.set(id, {
      id, value: '', valueAsNumber: NaN, checked: false, textContent: '', className: '',
      hidden: false, disabled: false, dataset: {}, defaultChecked: false, addEventListener() {},
    });
  }
  return elements.get(id);
}
globalThis.document = {
  getElementById: id => el(id),
  querySelectorAll: () => [],
};
let apiResponse = { ok: true, config: {} };
globalThis.__offlineApi = async () => apiResponse;

const source = readFileSync(path.join(root, 'src/console-ui/social-config.js'), 'utf8');
const importLine = "import { api } from './api.js';";
assert.ok(source.includes(importLine), '脚本应保留 api 导入语句');
const transformed = source
  .replace(importLine, 'const api = (...args) => globalThis.__offlineApi(...args);')
  + '\nexport { readV2Form };\n';

let counter = 0;
async function loadConsole() {
  counter += 1;
  const url = 'data:text/javascript;base64,' + Buffer.from(transformed, 'utf8').toString('base64') + '#offline-' + counter;
  return import(url);
}

function setFormValues(values) {
  for (const [id, value] of Object.entries(values)) el(id).value = value;
}

// 3) 控制台缺省：配置未提供时回落到 4 / 60 / 5000
{
  const mod = await loadConsole();
  apiResponse = { ok: true, config: {} };
  await mod.loadV2Config();
  assert.equal(el('v2MaxWakeMin').value, 4, '控制台缺省 maxWakePerMinute 应为 4');
  assert.equal(el('v2MaxWakeHour').value, 60, '控制台缺省 maxWakePerHour 应为 60');
  assert.equal(el('v2BatchWindowMs').value, 5000, '控制台缺省 batchWindowMs 应为 5000');
}

// 4) 空输入回退 4 / 60 / 5000；显式 0 限额保持不变；其他值原样保留
{
  const mod = await loadConsole();
  setFormValues({ v2MaxWakeMin: '', v2MaxWakeHour: '', v2BatchWindowMs: '' });
  let form = mod.readV2Form();
  assert.equal(form.wake.maxWakePerMinute, 4, '空输入 maxWakePerMinute 回退 4');
  assert.equal(form.wake.maxWakePerHour, 60, '空输入 maxWakePerHour 回退 60');
  assert.equal(form.wake.batchWindowMs, 5000, '空输入 batchWindowMs 回退 5000');

  setFormValues({ v2MaxWakeMin: '0', v2MaxWakeHour: '0', v2BatchWindowMs: '0' });
  form = mod.readV2Form();
  assert.equal(form.wake.maxWakePerMinute, 0, '显式 0 限额保持 0');
  assert.equal(form.wake.maxWakePerHour, 0, '显式 0 限额保持 0');
  assert.equal(form.wake.batchWindowMs, 0, '显式 0 聚合窗口保持 0');

  setFormValues({ v2MaxWakeMin: '7', v2MaxWakeHour: '30', v2BatchWindowMs: '2500' });
  form = mod.readV2Form();
  assert.equal(form.wake.maxWakePerMinute, 7);
  assert.equal(form.wake.maxWakePerHour, 30);
  assert.equal(form.wake.batchWindowMs, 2500);
}

// 5) 已保存配置中的显式 0 在填回表单和读回时都保持 0
{
  const mod = await loadConsole();
  apiResponse = { ok: true, config: { wake: { maxWakePerMinute: 0, maxWakePerHour: 0, batchWindowMs: 0 } } };
  await mod.loadV2Config();
  assert.equal(el('v2MaxWakeMin').value, 0, '已配置 0 不被缺省覆盖');
  assert.equal(el('v2MaxWakeHour').value, 0, '已配置 0 不被缺省覆盖');
  assert.equal(el('v2BatchWindowMs').value, 0, '已配置 0 不被缺省覆盖');
  const form = mod.readV2Form();
  assert.equal(form.wake.maxWakePerMinute, 0);
  assert.equal(form.wake.maxWakePerHour, 0);
  assert.equal(form.wake.batchWindowMs, 0);
}

console.log('test-interaction-defaults: OK');

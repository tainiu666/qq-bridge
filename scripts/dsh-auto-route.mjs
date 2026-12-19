import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildDispatchPlan, readTaskSpec } from '../src/dsh-auto-route.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  help: { type: 'boolean', short: 'h' }, spec: { type: 'string', short: 's' }, execute: { type: 'boolean' }, json: { type: 'boolean' }
} });
if (values.help) {
  console.log('用法：node scripts/dsh-auto-route.mjs --spec <任务规格.json> [--execute] [--json]');
  process.exit(0);
}
if (positionals.length || !values.spec) throw new Error('用法：node scripts/dsh-auto-route.mjs --spec <任务规格.json> [--execute] [--json]');
const plan = buildDispatchPlan(readTaskSpec(path.resolve(values.spec)), { cwd: process.cwd() });
if (plan.route === 'direct') {
  const output = { route: 'direct', reason: '任务适合主会话直接处理', plan };
  console.log(values.json ? JSON.stringify(output) : 'route=direct\n主会话直接处理，不创建 DSH 任务。');
} else if (!values.execute) {
  const output = { route: 'dsh', reason: '任务满足分发条件', plan };
  console.log(values.json ? JSON.stringify(output) : `route=dsh\n执行计划：node ${plan.args.map((item) => JSON.stringify(item)).join(' ')}`);
} else {
  const result = spawnSync(plan.command, plan.args, { cwd: plan.cwd, stdio: 'inherit', windowsHide: true });
  process.exitCode = result.status ?? 1;
}

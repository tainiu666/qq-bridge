// Reproduce and track all defects found during the QQ Bridge refactor review.
// Run from the repository root with: node scripts/test-refactor-regressions.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suites = [
  ['bridge syntax', ['--check', 'src/bridge.js']],
  ['console route contracts', ['--test', 'scripts/test-console-routes.mjs']],
  ['console operations', ['scripts/test-console-operations.mjs']],
  ['DSH inbox projection', ['--test', 'scripts/test-dsh-inbox-projection.mjs']],
  ['DSH dispatch state', ['--test', 'scripts/test-dsh-dispatch.mjs']],
  ['workspace reset', ['scripts/test-functional-recovery.mjs']],
  ['message send queue', ['--test', 'scripts/test-message-send-queue.mjs']],
  ['message delivery contract', ['--test', 'scripts/test-message-delivery.mjs']],
  ['message replay and dedupe', ['scripts/test-delivery-regressions.mjs']],
  ['QQ delivery receipts', ['--test', 'scripts/test-qq-delivery-receipts.mjs']],
  ['video link intent and recovery', ['--test', 'scripts/test-video-auto.mjs']],
  ['delivery ledger', ['scripts/test-qq-media-send.mjs']],
  // 该套件除群聊上下文与梗词库外，还覆盖分槽记忆与唤醒配置的纯策略模块（group-memory / group-wake）。
  ['group context, memory and wake policy', ['--test', 'scripts/test-group-context.mjs']],
  ['Bilibili and X downloader identity', ['--test', 'scripts/test-ytdlp-download-audio.mjs']],
  ['voice outbox', ['--test', 'scripts/test-voice-chain.mjs']],
  ['voice idle and GPU leases', ['--test', 'scripts/test-voice-idle.mjs']],
  ['singing limits', ['--test', 'scripts/test-sing-limits.mjs']],
  ['media normalization', ['--test', 'scripts/test-media-normalize.mjs']],
  ['X media position', ['scripts/test-video-link-chain.mjs']],
  ['clip behavior', ['--test', 'scripts/test-video-clip.mjs']],
  ['voice markers and final prompts', ['--test', 'scripts/test-functional-audit.mjs']],
  ['catchup scheduling', ['--test', 'scripts/test-catchup-wake.mjs']],
  ['MCP tool gates and delivery', ['scripts/test-tool-surface.mjs']],
  ['token usage ledger', ['scripts/test-token-usage.mjs']],
];

const failed = [];
for (const [name, args] of suites) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) {
    console.error(result.error.message);
    failed.push(name);
  } else if (result.status !== 0) {
    failed.push(name);
  }
}

console.log(`\nRegression suites failed: ${failed.length}/${suites.length}`);
if (failed.length) {
  console.log('Failing suites: ' + failed.join(', '));
  process.exitCode = 1;
} else {
  console.log('All regression suites passed.');
}

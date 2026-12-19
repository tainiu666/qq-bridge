// Reproduce and track all defects found during the QQ Bridge refactor review.
// Run from the repository root with: node scripts/test-refactor-regressions.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suites = [
  ['bridge syntax', ['--check', 'src/bridge.js']],
  ['service startup', ['scripts/test-start-lifecycle.mjs']],
  ['guard instance lock', ['scripts/test-guard-instance.mjs']],
  ['guard recovery', ['--test', 'scripts/test-guard-lifecycle.mjs']],
  ['guard voice watchdog', ['--test', 'scripts/test-guard-tts-watchdog.mjs']],
  ['bridge shutdown', ['--test', 'scripts/test-bridge-lifecycle.mjs']],
  ['service stop targets', ['--test', 'scripts/test-stop-targets.mjs']],
  ['console build and static contracts', ['scripts/test-console-static.mjs']],
  ['console route contracts', ['--test', 'scripts/test-console-routes.mjs']],
  ['voice action routes', ['--test', 'scripts/test-voice-actions.mjs']],
  ['gallery routes', ['--test', 'scripts/test-gallery-routes.mjs']],
  ['download routes', ['--test', 'scripts/test-download-routes.mjs']],
  ['video gif routes', ['--test', 'scripts/test-video-gif-route.mjs']],
  ['video frames routes', ['--test', 'scripts/test-video-frames-route.mjs']],
  ['console operations', ['scripts/test-console-operations.mjs']],
  ['DSH inbox projection', ['--test', 'scripts/test-dsh-inbox-projection.mjs']],
  ['DSH dispatch state', ['--test', 'scripts/test-dsh-dispatch.mjs']],
  ['workspace reset', ['scripts/test-functional-recovery.mjs']],
  ['message send queue', ['--test', 'scripts/test-message-send-queue.mjs']],
  ['outbound pacing and deduplication', ['--test', 'scripts/test-message-outbound-policy.mjs']],
  ['message delivery contract', ['--test', 'scripts/test-message-delivery.mjs']],
  ['message delivery cursors', ['--test', 'scripts/test-message-cursors.mjs']],
  ['message replay and dedupe', ['scripts/test-delivery-regressions.mjs']],
  ['QQ delivery receipts', ['--test', 'scripts/test-qq-delivery-receipts.mjs']],
  ['QQ video upload preparation', ['--test', 'scripts/test-video-preparation.mjs']],
  ['video link intent and recovery', ['--test', 'scripts/test-video-auto.mjs']],
  ['video worker policy', ['--test', 'scripts/test-video-worker-policy.mjs']],
  ['image preparation and delivery', ['--test', 'scripts/test-image-sender.mjs']],
  ['delivery ledger', ['scripts/test-qq-media-send.mjs']],
  // 该套件除群聊上下文与梗词库外，还覆盖分槽记忆与唤醒配置的纯策略模块（group-memory / group-wake）。
  ['group context, memory and wake policy', ['--test', 'scripts/test-group-context.mjs']],
  ['group reply context', ['--test', 'scripts/test-group-reply-context.mjs']],
  ['Bilibili and X downloader identity', ['--test', 'scripts/test-ytdlp-download-audio.mjs']],
  ['voice outbox', ['--test', 'scripts/test-voice-chain.mjs']],
  ['voice synthesis cache', ['--test', 'scripts/test-voice-cache.mjs']],
  ['voice idle and GPU leases', ['--test', 'scripts/test-voice-idle.mjs']],
  ['singing limits', ['--test', 'scripts/test-sing-limits.mjs']],
  ['media normalization', ['--test', 'scripts/test-media-normalize.mjs']],
  ['X media position', ['scripts/test-video-link-chain.mjs']],
  ['clip behavior', ['--test', 'scripts/test-video-clip.mjs']],
  ['clip delivery', ['--test', 'scripts/test-video-clip-handler.mjs']],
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

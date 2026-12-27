#!/usr/bin/env node
// 启动仓库外的独立「发语音」工具（../voice-tool 或 QQ_BRIDGE_VOICE_TOOL_DIR）。
// 早先 package.json 直接写 `cd ../voice-tool && node ...`，全新检出会静默按环境报错；
// 这里在调用前给出明确提示，并把子进程退出码透传出去。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasVoiceTool, voiceToolDir } from './voice-tool-locator.mjs';

const entry = process.argv[2];
if (!entry || !/^[a-z0-9-]+$/i.test(entry)) {
  console.error('用法：node scripts/run-voice-tool.mjs <voice-gui|voice-cli>');
  process.exit(2);
}
if (!hasVoiceTool()) {
  console.error('找不到独立发语音工具（voice-tool/）。');
  console.error('它是本仓库上一级的独立目录，请把它放在 ' + voiceToolDir());
  console.error('或设置环境变量 QQ_BRIDGE_VOICE_TOOL_DIR 指向 voice-tool 目录后重试。');
  process.exit(1);
}
const script = path.join(voiceToolDir(), entry + '.mjs');
if (!fs.existsSync(script)) {
  console.error('找到 voice-tool 目录，但缺少入口文件：' + script);
  process.exit(1);
}
const result = spawnSync(process.execPath, [script, ...process.argv.slice(3)], { stdio: 'inherit' });
if (result.error) {
  console.error('启动 voice-tool 失败：' + (result.error.message || result.error));
  process.exit(1);
}
process.exit(result.status ?? 1);

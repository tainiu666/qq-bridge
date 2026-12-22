import test from 'node:test';
import assert from 'node:assert/strict';
import { isSocialToolEnabled, normalizeSocialToolFlags, VOICE_INPUT_TOOLS, VOICE_OUTPUT_TOOLS } from '../src/social-tool-flags.js';

test('语音输入只受工具组控制，输出同时要求开启语音和工具组', () => {
  for (const group of [false, true]) for (const output of [false, true]) {
    const flags = normalizeSocialToolFlags({ sendVoice: String(group) });
    for (const name of VOICE_INPUT_TOOLS) assert.equal(isSocialToolEnabled(name, 'sendVoice', flags, output), group);
    for (const name of VOICE_OUTPUT_TOOLS) assert.equal(isSocialToolEnabled(name, 'sendVoice', flags, output), group && output);
    assert.equal(isSocialToolEnabled('qq_reply', undefined, flags, output), true);
  }
});

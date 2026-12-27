// 离线回归：阶段 2 首批拆出的 bridge 纯工具模块（keys / tokens / text / segments / log）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GUEST_SLOT_SUFFIX, slotLabelOf, normalizeConvKeyInput, baseKeyOfConv, unifiedAgentToken,
  sendAddressOfKey, slotKeyForScope, slotTokenOf, allowed, canonicalV2Key, encodeSelfKey,
  APPROVE_WORDS, REJECT_WORDS,
} from '../src/bridge-keys.js';
import {
  rememberAgentToken, forgetAgentToken, clearKnownAgentTokens,
  hasKnownTokenFragment, redactKnownTokensOnly, redactSensitiveText,
} from '../src/agent-tokens.js';
import { isSilentMarker, isInternalNarration, isSendToolName, escapeCqText, unquoteJsonString } from '../src/bridge-text.js';
import { sanitizeMediaSummary, extractMediaFromSegments } from '../src/media/segments.js';
import { createCappedLogger, localClock, withTimeout } from '../src/bridge-log.js';

// keys
assert.equal(GUEST_SLOT_SUFFIX, '.guest');
assert.equal(slotLabelOf('group:1.guest'), '群友槽');
assert.equal(slotLabelOf('group:1'), '管理员槽');
assert.equal(slotLabelOf('private:2'), '私聊');
assert.equal(normalizeConvKeyInput(' group:123.guest '), 'group:123');
assert.equal(baseKeyOfConv('group:1.guest'), 'group:1');
assert.equal(baseKeyOfConv('group:1#guest'), 'group:1');
assert.equal(slotKeyForScope('group:1.guest', 'guest'), 'group:1');
assert.deepEqual(sendAddressOfKey('group:456.guest'), ['group', '456']);
assert.deepEqual(unifiedAgentToken({ headers: { 'x-agent-token': 'a' } }, { token: 'a' }), { token: 'a' });
assert.match(unifiedAgentToken({ headers: { 'x-agent-token': 'a' } }, { token: 'b' }).error, /不一致/);
assert.equal(canonicalV2Key('group:0456'), 'group:456');
assert.equal(canonicalV2Key('group:0'), null);
assert.equal(canonicalV2Key('bad'), null);
assert.match(encodeSelfKey('group:0456'), /^qqb-g-456-[a-f0-9]{32}$/);
assert.equal(encodeSelfKey('bad'), '');
assert.equal(slotTokenOf('base', 'owner'), slotTokenOf('base', 'owner'));
assert.notEqual(slotTokenOf('base', 'owner'), slotTokenOf('base', 'guest'));
assert.equal(slotTokenOf('', 'owner'), '');
const acl = { allow: { group: ['1', 2] }, deny: { private: [9] }, allowAllWhenEmpty: false };
assert.equal(allowed('group', 2, acl), true);
assert.equal(allowed('group', 3, acl), false);
assert.equal(allowed('private', 9, acl), false);
assert.equal(allowed('group', 1, { ...acl, allow: {}, allowAllWhenEmpty: true }), true);
assert.ok(APPROVE_WORDS.has('ok') && REJECT_WORDS.has('no'));

// tokens / redaction
clearKnownAgentTokens();
const token = '0123456789abcdef0123456789abcdef';
rememberAgentToken('group:1', token);
assert.equal(redactKnownTokensOnly('前缀 ' + token + ' 后缀'), '前缀 *** 后缀');
assert.equal(redactKnownTokensOnly('前半 ' + token.slice(0, 10) + ' 后半'), '***');
assert.equal(redactKnownTokensOnly('前半0123 4567后半'), '***');
assert.equal(redactSensitiveText('token=' + token).includes(token), false);
assert.equal(hasKnownTokenFragment('x' + token.slice(4, 12) + 'y'), true);
assert.equal(hasKnownTokenFragment('普通聊天不会命中'), false);
forgetAgentToken('group:1');
assert.equal(hasKnownTokenFragment(token), false);
rememberAgentToken('group:1', token);
clearKnownAgentTokens();
assert.equal(hasKnownTokenFragment(token), false);

// text guards
assert.equal(isSilentMarker(' [silent] '), true);
assert.equal(isSilentMarker('说话'), false);
assert.equal(isInternalNarration('标了已读继续潜水'), true);
assert.equal(isInternalNarration('今天吃面'), false);
assert.equal(isSendToolName('mcp__snowluma__qq_send_message'), true);
assert.equal(isSendToolName('mcp__snowluma__qq_get_status'), false);
assert.equal(escapeCqText('a[CQ:face]b'), 'a[CQ：face]b');
assert.equal(unquoteJsonString('"你好"'), '你好');
assert.equal(unquoteJsonString('plain'), 'plain');

// media segments
const media = extractMediaFromSegments([
  { type: 'image', data: { file: 'a.png', url: 'https://x/a', sub_type: 0, emoji_id: 'e1', summary: 'a\nb' } },
  { type: 'image', data: { file: 'clip.mp4', url: 'https://x/v' } },
  { type: 'mface', data: { summary: '表情', key: 'k' } },
  { type: 'video', data: { file: 'v.mp4', url: 'https://x/v2', name: 'n'.repeat(70) } },
  { type: 'face', data: { id: 7, summary: 's' } },
]);
assert.equal(media.length, 5);
assert.deepEqual(media[0], {
  kind: 'image', file: 'a.png', url: 'https://x/a', subType: '0', summary: 'a b',
  emojiId: 'e1', emojiPackageId: '', emojiKey: '',
});
assert.equal(media[1].kind, 'video');
assert.equal(media[2].kind, 'sticker');
assert.equal(media[2].summary, '表情');
assert.equal(media[3].kind, 'video');
assert.equal(media[3].name.length <= 60, true);
assert.equal(media[4].kind, 'face');
assert.equal(sanitizeMediaSummary('x'.repeat(80), 5).length <= 5, true);

// logger + timeout
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-bridge-log-'));
try {
  const file = path.join(dir, 'nested', 'test.log');
  const append = createCappedLogger(file, 2);
  append('1\n'); append('2\n'); append('3\n');
  assert.equal(fs.existsSync(file + '.1'), true);
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), '1\n2\n3\n');
  append('4\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '4\n');
  assert.equal(localClock(new Date(2026, 0, 1, 4, 5, 6).getTime()), '04:05:06');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
await assert.rejects(() => withTimeout(new Promise(() => {}), 20, 'fixture'), /操作超时\(20ms\)：fixture/);
assert.equal(await withTimeout(Promise.resolve(42), 100, 'ok'), 42);

console.log('通过：bridge 拆分后的纯工具模块回归');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyVideoFailure, videoFailureUserHint } from '../src/video-failure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

assert.equal(classifyVideoFailure('解析失败: 帖子不存在、已删除、设为私密或需要登录（{"error_kind":"content_unavailable"}）').kind, 'source');
assert.equal(classifyVideoFailure('X 未向公开嵌入接口提供该帖子；可能受成人或敏感内容限制').kind, 'source');
assert.equal(classifyVideoFailure('请求超时：video.twimg.com').kind, 'network');
assert.equal(classifyVideoFailure('Client network socket disconnected before secure TLS connection was established').kind, 'network');
assert.equal(classifyVideoFailure('视频超过 200MB 上限').kind, 'limit');
assert.equal(classifyVideoFailure('X 没有返回可用的视频直链').kind, 'unknown');

const sourceHint = videoFailureUserHint('content_unavailable', { url: 'https://x.com/a/status/1', platform: 'X' });
assert.match(sourceHint, /已删除|私密|敏感内容/);
assert.match(sourceHint, /不是桥接卡住/);
const netHint = videoFailureUserHint('请求超时：video.twimg.com', { url: 'https://x.com/a/status/1', platform: 'X' });
assert.match(netHint, /网络超时/);
assert.match(netHint, /60 秒/);

const bridge = read('src/bridge.js');
assert.match(bridge, /const attemptTimeout = retry \? 30000 : 90000;/);
assert.match(bridge, /safeFetchRangedBuffer\(url, picked\.bytes/);
assert.match(bridge, /\.slice\(0, 3\);/);
assert.match(bridge, /请求超时\|超时\|fetch failed/);
assert.match(bridge, /const failure = classifyVideoFailure\(reason, url\);/);
assert.match(bridge, /videoFailureUserHint\(reason, \{ url, platform \}\)/);
const outbox = read('src/media/video-outbox.js');
assert.match(outbox, /const noticeKey = key \+ '\\n' \+ String\(text \|\| ''\);/);
console.log('通过：视频失败归类、用户提示与 X 超时配置回归测试');

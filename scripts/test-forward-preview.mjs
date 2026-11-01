// forwardPreviewText 自检：唤醒时把合并转发自动展开进提示词的渲染格式。
// 运行：node --test scripts/test-forward-preview.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardPreviewText } from '../src/forward.js';

const msg = (index, sender, text, extra = {}) => ({ index, sender, userId: '1000' + index, text, media: [], nestedForwardIds: [], ...extra });

test('正常展开：首行统计 + 每条「谁：说了什么」', () => {
  const out = forwardPreviewText('abc123', {
    total: 2,
    truncated: false,
    messages: [msg(1, '张三', '今晚打本吗'), msg(2, '李四', '来')]
  });
  const lines = out.split('\n');
  assert.match(lines[0], /id=abc123/);
  assert.match(lines[0], /共 2 条/);
  assert.equal(lines[1], '1. 张三：今晚打本吗');
  assert.equal(lines[2], '2. 李四：来');
  assert.equal(lines.length, 3);
});

test('没写文字的条目显示占位，媒体数量带上', () => {
  const out = forwardPreviewText('x', {
    total: 1,
    messages: [msg(1, '王五', '', { media: [{ kind: 'image', url: 'http://a/1.jpg' }, { kind: 'image', url: 'http://a/2.jpg' }] })]
  });
  assert.match(out, /1\. 王五：（没写文字）［2 个媒体］/);
});

test('截断时有「只看前几条」与「还有 N 条没展开」', () => {
  const out = forwardPreviewText('x', { total: 30, truncated: true, messages: [msg(1, 'A', 'hi'), msg(2, 'B', 'yo')] });
  assert.match(out.split('\n')[0], /只展开了前几条/);
  assert.match(out, /后面还有 28 条没展开/);
});

test('嵌套转发给出补查提示', () => {
  const out = forwardPreviewText('x', { total: 1, messages: [msg(1, 'A', '看这个', { nestedForwardIds: ['nested999'] })] });
  assert.match(out, /套了一层聊天记录（id=nested999）/);
  assert.match(out, /qq_get_forward_msg/);
});

test('带 mediaCount 时说明图片已直接附上', () => {
  const out = forwardPreviewText('x', { total: 1, messages: [msg(1, 'A', '图')] }, { mediaCount: 3 });
  assert.match(out, /3 张图片已经直接附在本次消息里/);
});

test('空内容给出「读不出」而不是空串', () => {
  const out = forwardPreviewText('gone', { total: 0, messages: [] });
  assert.match(out, /id=gone/);
  assert.match(out, /读不出内容/);
});

test('maxLines 限制展开条数', () => {
  const messages = Array.from({ length: 10 }, (_, i) => msg(i + 1, 'A', 'line' + (i + 1)));
  const out = forwardPreviewText('x', { total: 10, messages }, { maxLines: 3 });
  assert.equal(out.split('\n').length, 5); // 首行 + 3 条 + 剩余提示
  assert.match(out, /后面还有 7 条没展开/);
});

test('空白字符被压成单空格，避免破坏排版', () => {
  const out = forwardPreviewText('x', { total: 1, messages: [msg(1, 'A', '  多\n空   白  ')] });
  assert.equal(out.split('\n')[1], '1. A：多 空 白');
});

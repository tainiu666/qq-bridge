import assert from 'node:assert/strict';
import { replyEvidence } from '../src/context-evidence.js';

const task = (over = {}) => ({ targetSeq: 10, updateSeq: 12, owner: false, at: 1000, updatedAt: 1000, blocks: 1, attempts: 0, status: 'waiting', ...over });
const m = (seq, over = {}) => ({ seq, userId: 'u1', isSelf: false, isOwner: false, plain: '', text: '', address: null, recalled: false, ...over });
const self = (over = {}) => ({ seq: undefined, userId: 'bot', isSelf: true, isOwner: false, plain: '收到', text: '收到', address: null, recalled: false, ...over });
const st = (over = {}) => ({ recentMessages: [], unread: [], pendingCatchup: [], modelSeenSeqs: new Set(), lastReadThroughSeq: 0, ...over });
const base = (over = {}) => st({ recentMessages: [m(10), m(12)], ...over });

let passed = 0;
function test(name, fn) { fn(); passed += 1; }

test('invalid task / state -> missing', () => {
  assert.equal(replyEvidence(null, base()), 'missing');
  assert.equal(replyEvidence(task({ targetSeq: 0 }), base()), 'missing');
  assert.equal(replyEvidence(task({ targetSeq: 1.5 }), base()), 'missing');
  assert.equal(replyEvidence(task({ updateSeq: 10 }), base()), 'missing');
  assert.equal(replyEvidence(task({ updateSeq: 9 }), base()), 'missing');
  assert.equal(replyEvidence(task({ targetSeq: '10' }), base()), 'missing');
  assert.equal(replyEvidence(task(), null), 'missing');
  assert.equal(replyEvidence(task(), st()), 'missing');
});

test('bot quoted target -> answered (seq and seq-less)', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), self({ inReplyToSeq: 10 })] })), 'answered');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), self({ seq: 13, inReplyToSeq: 10 })] })), 'answered');
});

test('update supplement by same speaker, bot quotes update -> answered', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), self({ inReplyToSeq: 12 })] })), 'answered');
  assert.equal(replyEvidence(task(), st({ unread: [m(10)], pendingCatchup: [m(12), self({ inReplyToSeq: 12 })] })), 'answered');
});

test('update from another speaker: quoting it is not answering target', () => {
  const s = base({ recentMessages: [m(10), m(12, { userId: 'u2' }), self({ inReplyToSeq: 12 })] });
  assert.equal(replyEvidence(task(), s), 'unseen');
});

test('unreferenced self message / other speaker quote / read state are not answers', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), self()] })), 'unseen');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), m(13, { userId: 'u2', inReplyToSeq: 10 })] })), 'unseen');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12)], modelSeenSeqs: new Set([10, 12]) })), 'seen');
});

test('update seen via modelSeenSeqs Set/array or lastReadThroughSeq', () => {
  assert.equal(replyEvidence(task(), base({ modelSeenSeqs: new Set([12]) })), 'seen');
  assert.equal(replyEvidence(task(), base({ modelSeenSeqs: [12] })), 'seen');
  assert.equal(replyEvidence(task(), base({ lastReadThroughSeq: 12 })), 'seen');
  assert.equal(replyEvidence(task(), base({ lastReadThroughSeq: 11 })), 'unseen');
  assert.equal(replyEvidence(task(), base({ modelSeenSeqs: new Set([10]) })), 'unseen');
});

test('target or update missing -> missing; read watermark still proves seen', () => {
  assert.equal(replyEvidence(task(), st({ recentMessages: [m(12)] })), 'missing');
  assert.equal(replyEvidence(task(), st({ recentMessages: [m(10)] })), 'missing');
  assert.equal(replyEvidence(task(), st({ recentMessages: [m(10)], lastReadThroughSeq: 12 })), 'seen');
  assert.equal(replyEvidence(task(), st({ recentMessages: [m(12)], modelSeenSeqs: new Set([12]) })), 'missing');
});

test('target missing but bot reply quotes target -> answered', () => {
  assert.equal(replyEvidence(task(), st({ recentMessages: [self({ inReplyToSeq: 10 })] })), 'answered');
});

test('target recalled / update recalled / bot reply recalled -> cancelled', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10, { recalled: true }), m(12)] })), 'cancelled');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12, { recalled: true })] })), 'cancelled');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12), self({ inReplyToSeq: 10, recalled: true })] })), 'cancelled');
});

test('latest bot reference decides recalled vs answered', () => {
  const reAnswered = base({ recentMessages: [m(10), m(12), self({ inReplyToSeq: 10, recalled: true }), self({ inReplyToSeq: 10 })] });
  assert.equal(replyEvidence(task(), reAnswered), 'answered');
  const reRecalled = base({ recentMessages: [m(10), m(12), self({ inReplyToSeq: 10 }), self({ inReplyToSeq: 10, recalled: true })] });
  assert.equal(replyEvidence(task(), reRecalled), 'cancelled');
});

test('original speaker explicit cancel/refuse -> cancelled; text field works too', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(11, { plain: '算了，不用回了' }), m(12)] })), 'cancelled');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(12, { plain: '', text: '取消' })] })), 'cancelled');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(11, { plain: '不需要了，你别管' }), m(12)] })), 'cancelled');
});

test('other speaker, negated cancel, or recalled cancel message does not cancel', () => {
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(11, { userId: 'u2', plain: '算了' }), m(12)] })), 'unseen');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(11, { plain: '别取消，继续' }), m(12)] })), 'unseen');
  assert.equal(replyEvidence(task(), base({ recentMessages: [m(10), m(11, { plain: '算了', recalled: true }), m(12)] })), 'unseen');
});

test('owner fallback when userId missing; non-owner cannot be attributed', () => {
  const ownerState = st({ recentMessages: [m(10, { userId: null, isOwner: true }), m(11, { userId: null, isOwner: true, plain: '不问了' }), m(12, { userId: null, isOwner: true })] });
  assert.equal(replyEvidence(task({ owner: true }), ownerState), 'cancelled');
  const peers = st({ recentMessages: [m(10, { userId: null }), m(11, { userId: null, plain: '算了' }), m(12, { userId: null })] });
  assert.equal(replyEvidence(task(), peers), 'unseen');
});

test('dedupe by seq across recent/unread/pendingCatchup; recalled wins', () => {
  const s = st({ recentMessages: [m(10), m(12)], pendingCatchup: [m(10, { recalled: true })] });
  assert.equal(replyEvidence(task(), s), 'cancelled');
  const answeredOnce = st({ recentMessages: [m(10), m(12)], pendingCatchup: [m(12), self({ inReplyToSeq: 10 })] });
  assert.equal(replyEvidence(task({ updateSeq: 12 }), answeredOnce), 'answered');
});

test('ignores paused/blocked task fields; null arrays tolerated; does not mutate input', () => {
  const t = task({ owner: true, blocks: 99, attempts: 1, status: 'unknown' });
  const s = base({ unread: [m(10)], modelSeenSeqs: new Set([12]), recentMessages: [m(12)] });
  const before = structuredClone(s);
  assert.equal(replyEvidence(t, s), 'seen');
  assert.deepStrictEqual(s, before);
  assert.equal(replyEvidence(t, { recentMessages: null, unread: [m(10), m(12)], pendingCatchup: undefined, modelSeenSeqs: new Set([12]), lastReadThroughSeq: 0 }), 'seen');
});

console.log(`replyEvidence tests passed: ${passed}`);

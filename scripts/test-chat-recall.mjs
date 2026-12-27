import assert from 'node:assert/strict';
import {
  emptyMemoryBucket,
  memoryTopicTerms,
  scoreMemoryRelevance,
  formatMemoryBucketText,
  refreshTopicMentions,
  appendMemory,
  updateMemory,
  readMemory
} from '../src/group-memory.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MIN = 60 * 1000;
const makeTopic = (text, age = 1, participants = [], pendingQuestion = '') => ({
  text, lastMentionAt: NOW - age * MIN, participants, pendingQuestion
});
const makeThought = (text, age = 1, expiresIn = 60 * MIN) => ({
  text, motivation: 'curiosity', createdAt: NOW - age * MIN, expiresAt: NOW + expiresIn
});
const bucket = {
  activeTopics: [
    makeTopic('原神新版本今天开放', 30, ['张三']),
    makeTopic('昨晚的电影很好看', 1, ['李四']),
    makeTopic('今天中午吃什么', 1, ['王五']),
    makeTopic('原神过期话题', 25 * 60, ['张三'])
  ],
  pendingThoughts: [
    makeThought('想问问原神新角色强不强', 20),
    makeThought('想提醒大家带伞', 1),
    makeThought('原神过期想法', 2, -1)
  ],
  memberImpressions: {
    张三: { traits: ['爱玩原神', '摄影师'], interactionCount: 3, lastSeenAt: NOW - 3 * MIN },
    李四: { traits: ['喜欢电影'], interactionCount: 1, lastSeenAt: NOW - MIN }
  }
};

// 1. 分词：泛词、时间词、语气词不进入检索词；实体词保留
assert.deepEqual(memoryTopicTerms('今天怎么样？'), []);
assert.deepEqual(memoryTopicTerms('现在什么时间'), []);
assert.deepEqual(memoryTopicTerms('哈哈哈哈'), []);
const terms = memoryTopicTerms('昨晚原神新版本怎么样');
assert(terms.includes('原神') && terms.includes('版本'));
assert(!terms.includes('昨晚') && !terms.includes('怎么样'));
const enTerms = memoryTopicTerms('what about music today');
assert(enTerms.includes('music') && !enTerms.includes('today'));

// 2. 打分：泛词 0 分；直接命中高于同义；实体/参与者/时效可加权；无关为 0
assert.equal(scoreMemoryRelevance('今天吃什么', ['今天', '什么']), 0);
assert.equal(scoreMemoryRelevance('完全无关', ['原神']), 0);
assert(scoreMemoryRelevance('原神启动', ['原神']) > 0);
assert(scoreMemoryRelevance('聊电影', ['影片']) > 0);
assert(scoreMemoryRelevance('电影', ['电影']) > scoreMemoryRelevance('电影', ['影片']));
assert(scoreMemoryRelevance('iPhone 16 评测', ['iphone']) > scoreMemoryRelevance('天气不错', ['天气']));
assert(
  scoreMemoryRelevance('原神组队 张三', ['张三'], { participants: ['张三'] }) >
  scoreMemoryRelevance('原神组队 张三', ['张三'])
);
const fresh = scoreMemoryRelevance('原神', ['原神'], { now: NOW, lastMentionAt: NOW - MIN });
const stale = scoreMemoryRelevance('原神', ['原神'], { now: NOW, lastMentionAt: NOW - 5 * 60 * MIN });
assert(fresh > stale);

// 3. 正常召回：只取相关话题/想法/印象，过期条目和无关旧条目都不混入
const out = formatMemoryBucketText(bucket, { topic: '原神新版本怎么样', now: NOW });
assert(out.includes('原神新版本今天开放'));
assert(out.includes('想问问原神新角色强不强'));
assert(out.includes('张三'));
assert(!out.includes('昨晚的电影'));
assert(!out.includes('想提醒大家带伞'));
assert(!out.includes('李四'));
assert(!out.includes('原神过期话题'));
assert(!out.includes('原神过期想法'));

// 4. 同义召回：问影片能带出聊电影的话题
const movieBucket = {
  activeTopics: [makeTopic('周末一起看电影', 10, ['李四'])],
  pendingThoughts: [],
  memberImpressions: {}
};
const movieOut = formatMemoryBucketText(movieBucket, { topic: '有什么影片推荐', now: NOW });
assert(movieOut.includes('周末一起看电影'));

// 5. 反例：泛词/时间词话题不召回任何东西；未传 topic 才回退最近条目
assert.equal(formatMemoryBucketText(bucket, { topic: '今天怎么样', now: NOW }), '');
assert.equal(formatMemoryBucketText(bucket, { topic: '现在什么时间', now: NOW }), '');
const fallback = formatMemoryBucketText(
  { activeTopics: [makeTopic('随便一个话题', 1)], pendingThoughts: [], memberImpressions: {} },
  { now: NOW }
);
assert(fallback.includes('随便一个话题'));

// 6. 时效排序 + 上限：同等相关时保留更新的 10 条，最旧一条被裁掉
const manyTopics = Array.from({ length: 11 }, (_, i) => makeTopic(`原神话题${i}`, (11 - i) * 10));
const manyOut = formatMemoryBucketText(
  { activeTopics: manyTopics, pendingThoughts: [], memberImpressions: {} },
  { topic: '原神', now: NOW }
);
assert(!manyOut.includes('原神话题0'));
assert(manyOut.includes('原神话题10'));

// 7. 刷新：recentMessages 数组里只提人名/只说泛词不刷新；真正重提关键词才刷新两槽
const makeState = () => ({
  memory: {
    owner: { activeTopics: [{ text: '原神新版本组队', participants: ['张三'], lastMentionAt: 1000 }], pendingThoughts: [], memberImpressions: {} },
    guest: {
      activeTopics: [
        { text: '原神新版本组队', participants: ['张三', '李四'], lastMentionAt: 1000 },
        { text: '周末看电影', participants: ['张三'], lastMentionAt: 1000 }
      ],
      pendingThoughts: [], memberImpressions: {}
    }
  }
});
const state = makeState();
const recentMessages = ['张三来了', '今天怎么样'];
refreshTopicMentions(state, recentMessages);
assert.equal(state.memory.guest.activeTopics[0].lastMentionAt, 1000);
assert.equal(state.memory.guest.activeTopics[1].lastMentionAt, 1000);
assert.equal(state.memory.owner.activeTopics[0].lastMentionAt, 1000);
refreshTopicMentions(state, [{ text: '原神更新了' }]);
assert(state.memory.guest.activeTopics[0].lastMentionAt > 1000);
assert.equal(state.memory.guest.activeTopics[1].lastMentionAt, 1000);
assert(state.memory.owner.activeTopics[0].lastMentionAt > 1000);
const state2 = makeState();
refreshTopicMentions(state2, '张三今天来了');
assert.equal(state2.memory.guest.activeTopics[0].lastMentionAt, 1000);
refreshTopicMentions(state2, '今晚原神新版本怎么样');
assert(state2.memory.guest.activeTopics[0].lastMentionAt > 1000);

// 8. 原 API 兼容：写入、编辑、读取与空桶结构保持
const state3 = { memory: { owner: emptyMemoryBucket(), guest: emptyMemoryBucket() } };
assert.equal(appendMemory(state3, 'activeTopic', '周末一起看电影', { participants: ['李四'] }, 'guest', { now: NOW }), true);
assert.equal(readMemory(state3, 'guest', 'activeTopic').activeTopics.length, 1);
assert.equal(updateMemory(state3, 'guest', { category: 'activeTopic', oldContent: '周末一起看电影', newContent: '周末去看电影' }), null);
assert.equal(readMemory(state3, 'guest', 'activeTopic').activeTopics[0].text, '周末去看电影');
const sanitized = formatMemoryBucketText(bucket, { topic: '原神新版本', now: NOW, sanitize: (s) => `【${s}】` });
assert(sanitized.includes('【原神新版本今天开放】'));

console.log('test-chat-recall: 全部断言通过');

import fs from 'node:fs';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const base = 'http://127.0.0.1:3100';
const H = { 'content-type': 'application/json', 'x-console-token': tok };
const post = async (p, b) => {
  const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const add = await post('/api/study/note', { action: 'add', topic: '影之刃零发售', note: '10/29 正式发售，评测 88 分，IGN 夸战斗批故事保守，群里在拿它跟黑神话比地图', source: 'https://www.bilibili.com', tags: ['游戏', '新作'], key: 'group:780075412' });
console.log('ADD', JSON.stringify(add).slice(0, 300));
const list = await post('/api/study/note', { action: 'list', limit: 5 });
console.log('LIST', JSON.stringify(list).slice(0, 500));
// 模拟她的 agent 调用（无 x-agent-token，只带 x-agent-call）
const r2 = await fetch(base + '/api/study/note', { method: 'POST', headers: { ...H, 'x-agent-call': '1' }, body: JSON.stringify({ action: 'add', topic: 'agent无令牌测试', note: '她能不带会话令牌写笔记' }) });
console.log('AGENT_NO_TOKEN', r2.status, JSON.stringify(await r2.json().catch(() => null)).slice(0, 200));

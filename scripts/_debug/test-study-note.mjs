
const base = 'http://127.0.0.1:3100';
const post = async (p, b) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const add = await post('/api/study/note', { action: 'add', topic: '影之刃零发售', note: '10/29 正式发售，评测 88 分，IGN 夸战斗批故事保守，群里在拿它跟黑神话比地图', source: 'https://www.bilibili.com', tags: ['游戏', '新作'], key: 'group:780075412' });
console.log('ADD', JSON.stringify(add).slice(0, 400));
const list = await post('/api/study/note', { action: 'list', limit: 5 });
console.log('LIST', JSON.stringify(list).slice(0, 600));
const search = await post('/api/study/note', { action: 'search', query: '影之刃' });
console.log('SEARCH', JSON.stringify(search).slice(0, 400));

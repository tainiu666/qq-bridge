
import fs from 'node:fs';
const tok = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();
const base = 'http://127.0.0.1:3100';
const H = { 'content-type': 'application/json', 'x-agent-call': '1', 'x-console-token': tok };
const post = async (p, b) => {
  const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b) });
  const t = await r.text();
  return r.status + ' :: ' + t.slice(0, 260);
};
console.log('WEB_READ', await post('/api/web/read', { url: 'https://tieba.baidu.com/f?kw=%E6%B8%B8%E6%88%8F' }));
console.log('VIDEO_FRAMES', await post('/api/media/video-frames', {}));
console.log('SEND_GUARD', await post('/api/socialV2/send-message', { key: 'group:780075412', text: 'x' }));
console.log('MEM_APPEND', await post('/api/socialV2/memory-append', { key: 'group:780075412', category: 'activeTopic', content: '测试无令牌写入' }));

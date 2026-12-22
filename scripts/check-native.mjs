import assert from 'node:assert/strict';
import { createNativeProbe, executable } from './perf-native.mjs';

const cases = [
  '', 'plain', '<p>中文 &amp; English 🙂</p>', '<h2>标题</h2><p>内容</p>',
  '<script>隐藏</script>hi<noscript>bye</noscript>', 'a<br />b<hr>c',
  '<table><tr><td>1</td><td>2</td></tr></table>', '<div>  content\r\n</div>',
  '&ZERO;&quot;&nbsp;&apos;&#x1f600;&#65;&#0;&#X41;', '<!-- text -->1',
  '<p>unfinished', 'x < y', '<svg>drop</svg><template>drop</template>',
  '<b>中</b>'.repeat(30000), '<p>testing sample abc</p>'.repeat(40000)
];
const probe = createNativeProbe();
try {
  assert.equal((await probe.request(Buffer.alloc(0), 0)).toString(), 'qq-perf/1');
  for (const html of cases) {
    const result = await probe.compare(html);
    assert.ok(result.available && result.equal, 'mismatch for ' + html.slice(0, 45));
  }
  const expected = { hello: 1, html: cases.length, full: 0, hair: 0, pair: 0,
    bytes: cases.reduce((total, text) => total + Buffer.byteLength(text), 0) };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(JSON.parse(await probe.request(Buffer.alloc(0), 4)), expected);
  }
  assert.equal((await probe.compare('a'.repeat(2 ** 21 + 1))).available, false);
} finally { probe.close(); }
const absent = createNativeProbe({ binary: executable + '.missing' });
try {
  assert.deepEqual(await absent.compare('<div>回退</div>'), {text: '回退', equal:false, available:false});
} finally { absent.close(); }
console.log('Native parity cases passed:', cases.length);

for (const source of [
  'process.exit(1)',
  'setInterval(() => {}, 10000)',
  'process.stdout.write(Buffer.from([255,255,255,255]))',
  'process.stdout.write(Buffer.from([0,0,0,1,255]))',
  'process.stdout.write(Buffer.from([0,0,0,1,97]))'
]) {
  const mock = createNativeProbe({ binary: process.execPath, args: ['-e', source],
    timeoutMs: source.startsWith('setInterval') ? 150 : 3000 });
  try {
    const result = await mock.compare('<div>baseline</div>');
    assert.equal(result.text, 'baseline');
    assert.equal(result.equal, false);
    assert.equal(result.available, source.endsWith('97]))'));
  } finally { mock.close(); }
}

for (const [op, bytes] of [[0, 1], [4, 1], [5, 2], [2, 1], [3, 64 * 32 * 3], [255, 0]]) {
  const invalid = createNativeProbe();
  try { await assert.rejects(invalid.request(Buffer.alloc(bytes), op)); }
  finally { invalid.close(); }
}

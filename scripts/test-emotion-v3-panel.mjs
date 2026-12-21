import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { renderConsole } from './build-console.mjs';

const read = file => readFileSync(new URL('../src/console-ui/'+file,import.meta.url),'utf8');
const html = read('views/emotion.html');
const social = read('views/social-v2.html');
const js = read('relations.js');
const bundle = await renderConsole();

test('独立入口及六个功能区各出现一次，旧面板已移除',()=>{
  assert.equal(bundle.split('data-view="emotion"').length,2);
  assert.equal(bundle.split('id="emotionCenter"').length,2);
  assert.doesNotMatch(bundle,/id="(?:emotionV3Panel|emotionReplayPanel|relationListPanel|moodListRows)"/);
  assert.doesNotMatch(social,/群聊心情|群友关系|情绪诊断|群聊情绪回放/);
  for (const name of ['mood','relations','memory','events','simulate','settings']) {
    assert.equal(html.split('data-pane="'+name+'"').length,2);
    assert.equal(html.split('data-panel="'+name+'"').length,2);
  }
});

test('页面节点、图表和本地样式完整',()=>{
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(ids.length,new Set(ids).size);
  for (const [,name] of js.matchAll(/\bel\('([A-Z]\w*)'\)/g)) assert.ok(ids.includes('ec'+name),name);
  const charts = read('emotion-charts.js');
  assert.match(charts,/成员关系雷达图/);
  assert.match(charts,/近 24 小时心情趋势/);
  assert.match(charts,/24 \* 60 \* 60 \* 1000/);
  assert.match(read('styles/emotion.css'),/@media\(max-width:850px\)/);
});

test('共用选择和快照，保留事件试算与管理操作',()=>{
  for (const name of ['ecGroup','ecMember']) assert.equal(html.split('id="'+name+'"').length,2);
  for (const route of ['emotion-v3','emotion-replay','mood','relation'])
    assert.ok(js.includes('/api/socialV2/'+route));
  assert.match(js,/version !== generation/);
  assert.match(js,/id !== trial/);
  assert.match(js,/confirmRemove:action==='remove'/);
  assert.match(js,/esc\(m.summary\)/);
  assert.match(js,/esc\(e.reason\)/);
  assert.match(js,/esc\(person.name\)/);
  assert.doesNotMatch(js,/\$\{(?:member|e|m|person)\.(?:summary|name|reason|legacy|current)\}[^\n]*<\//);
});

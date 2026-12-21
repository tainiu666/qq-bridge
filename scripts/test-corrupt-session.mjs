import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corruptStoredSession } from '../src/message-turns.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const sid = 'qqb-g-456-' + 'a'.repeat(32);
const other = 'qqb-g-456-' + 'b'.repeat(32);
const bad = id => 'stored session "' + id + '" is corrupt: session "' + id + '": stored log is corrupt: successful compaction/end requires one summary';
test('只认明确且一致的会话损坏错误', () => {
  assert.equal(corruptStoredSession(new Error('resume failed: ' + bad(sid))), sid);
  for (const msg of ['gateway timeout', 'session is corrupt',bad('unrelated'),bad(sid).replace(sid,other)]) assert.equal(corruptStoredSession(msg),'');
  assert.equal(corruptStoredSession({message:bad(sid),details:{sessionId:other}}),'');
});
test('损坏的群会话不影响其他槽，不归档，旧事件不得移除新映射',async t=>{
  const h=await bridgeHarness();t.after(()=>h.close());
  h.setMode('reserved2');
  const key='group:456';
  h.state.sessions[key]=sid;
  h.state.sessions[key+'#guest']=other;
  let archived=0;
  h.api.workspace.archiveSession=async()=>{ archived++; };
  const error={code:'gateway/internal',message:bad(sid)};
  const stream=()=>h.dispatchDshFrame({payload:{type:'stream/error',error}});
  await stream();
  assert.equal(h.state.sessions[key],undefined);
  assert.equal(h.state.sessions[key+'#guest'],other);
  h.state.sessions[key]='replacement';
  await stream();
  assert.equal(h.state.sessions[key],'replacement');
  assert.equal(archived,0);
});
test('选模型遇到确切损坏立即停止重试',async t=>{
  const h=await bridgeHarness();t.after(()=>h.close());
  let calls=0;
  h.api.sessions.selectModel=async()=>{calls++;throw Error(bad(sid))};
  assert.equal(await h.ensureChatModel(sid),'corrupt');
  assert.equal(calls,1);
});

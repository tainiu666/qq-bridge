import assert from 'node:assert/strict';
import test from 'node:test';
import {shortlist,acceptJoint} from '../src/joint-select.js';
const rows=Array.from({length:8},(_,i)=>({seed:i,text:'句'+i,ok:true,mos:3,eres:0.7,cam:0.65,coverage:1,sentence:i,variant:1}));
const tuned=rows.map(x=>({...x,eres:0.76,cam:0.69}));
test('筛选优先通过数，缺句、重复均拒绝',()=>{
  const a=rows.slice(0,4),b=tuned.slice(0,4).map(x=>({...x,variant:2}));
  assert.equal(shortlist([...a,...b])[0].variant,2);
  b[1].ok=false;
  assert.equal(shortlist([...a,...b])[0].variant,1);
  assert.throws(()=>shortlist(a.slice(1)));
  assert.throws(()=>shortlist([...b,b[0]]));
});
test('拒绝单模型回退、波动变大、留验失败和对照错位',()=>{
  assert.ok(acceptJoint(rows,rows,tuned).accepted);
  for(const change of [{cam:0.3},{mos:2.69},{coverage:0.9},{eres:0.9},{ok:false}]){
    const copy=structuredClone(tuned);
    Object.assign(copy[7],change);
    assert.equal(acceptJoint(rows,rows,copy).accepted,false);
  }
  assert.throws(()=>acceptJoint(rows,rows,tuned.toReversed()));
  assert.throws(()=>acceptJoint(rows,rows,tuned.slice(1)));
});

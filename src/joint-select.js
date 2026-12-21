import { jointStats } from './joint-stats.js';

export function shortlist(rows) {
  const groups=Object.entries(Object.groupBy(rows,r=>r.variant)).map(([v,items])=>{
    if(items.length!==4 || items.map(r=>r.sentence).sort().join()!=='0,1,2,3')throw Error('筛选样本缺失或重复');
    const stats=jointStats(items);
    return {variant:Number(v),...stats,rank:stats.score-40*stats.sd};
  });
  if(!groups.length)throw Error('无候选');
  return groups.sort((x,y)=>y.passed-x.passed||y.rank-x.rank||x.variant-y.variant);
}

// Select only from the first four sentences. A failed holdout never promotes a runner-up.
export function acceptJoint(original,reference,tuned) {
  const [o,r,t]=[original,reference,tuned].map(rows=>{
    if(rows.length!==8 || new Set(rows.map(row=>row.seed)).size!==8 ||
       rows.some((row,i)=>row.seed!==original[i].seed || row.text!==original[i].text))throw Error('八句对照不一致');
    return jointStats(rows);
  });
  const v=jointStats(tuned.slice(4));
  const reasons=[];
  if(!t.eligible)reasons.push('逐句质检');
  if(t.eres<o.eres||t.cam<o.cam)reasons.push('单项声纹低于原版');
  if(t.identity<=Math.max(o.identity,r.identity))reasons.push('双声纹未提高');
  if(t.sd>r.sd)reasons.push('声纹波动增加');
  if(t.mos<o.mos-0.05||t.coverage<o.coverage)reasons.push('音质或回读下降');
  if(v.identity<jointStats(original.slice(4)).identity)reasons.push('复测声纹下降');
  return {original:o,reference:r,tuned:t,validation:v,reasons,accepted:!reasons.length};
}

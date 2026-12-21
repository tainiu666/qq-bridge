import {ownerIntervention} from '../attitude.js';
import {observe,emotionKey,normalizeEmotionConfig} from '../emotion.js';
import {preview} from './emotion-insights.js';

// 每行可用“成员编号|内容”指定同群成员，虚拟时钟最多向前 90 天。
export function simulate(store,key,config,ownerId,userId,lines,body,now) {
  const step=Number(body.stepMinutes??1);
  if (!Number.isFinite(step) || step<0 || step>4320 || lines.length>30) throw Error('时间或轮数超限');
  const msgs=lines.map((line,i)=>{
    const m=/^(\d{1,20})[|｜](.+)$/.exec(line);
    const id=m?.[1] || userId;
    return {userId:id,text:m?.[2] || line,convKey:key,atMs:now+Math.round(i*step*60000),
      addressedToSelf:true,isOwner:id===String(ownerId)};
  });
  for (const m of msgs) if (m.isOwner) m.intervention=ownerIntervention(m.text);
  const sim={...config,ownerQQ:ownerId,enabled:true,mode:'v3'};
  function run(cfg) {
    const copy={convs:{[key]:structuredClone(store.convs[key])},users:{}};
    if (msgs.some(m=>m.intervention)) for (const [p,u] of Object.entries(store.users))
      if (u.convKey===key) copy.users[p]=structuredClone(u);
    for (const m of msgs) {
      const k=emotionKey(key,m.userId);
      if (store.users[k]) copy.users[k]=structuredClone(store.users[k]);
    }
    return msgs.map(m=>{
      const r=observe(copy,{...m,cfg});
      return {...r.diagnostics,intervention:r.trace?.intervention,userId:m.userId,at:m.atMs,affinity:r.relation?.affinity,
        grudge:r.relation?.grudge,mood:r.snapshotAfter.mood,
        plan:preview(copy,key,cfg,m.userId,m.atMs,m.isOwner)};
    });
  }
  const rows=run(sim);
  const variant=body.compare;
  let comparison;
  if (variant==='v31') comparison=run({...sim,v31:true,v32:false});
  if (variant==='draft') {
    const {gain,traits,guestPositiveScale,relGainScale,relLossScale,baseline,halfLife,maxMessageDelta,dailyGainCap,
      fatigueWindowMin,fatigueStrength,relationDecayDays}=body.draft||{};
    const patch=Object.fromEntries(Object.entries({gain,guestPositiveScale,relGainScale,relLossScale,maxMessageDelta,dailyGainCap,
      fatigueWindowMin,fatigueStrength,relationDecayDays}).filter(([,v])=>Number.isFinite(v)));
    comparison=run({...normalizeEmotionConfig({...sim,...patch,traits:{...sim.traits,...traits},
      baseline:{...sim.baseline,...baseline},halfLife:{...sim.halfLife,...halfLife}},sim.grudge),ownerQQ:ownerId});
  }
  return {ok:true,...rows.at(-1),rows,comparison};
}

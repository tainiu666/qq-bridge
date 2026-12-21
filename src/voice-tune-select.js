import { summarizeTakes } from './voice-tune-score.js';

// This fixed benchmark uses only these traditional/simplified pairs.
export function transcriptCoverage(text, heard) {
  const pairs = {陽:'阳',們:'们',馬:'马',來:'来',園:'园',這:'这',裡:'里',還:'还',氣:'气',點:'点',會:'会',兒:'儿',剛:'刚',邊:'边',見:'见',隻:'只',貓:'猫',飯:'饭',麼:'么',說:'说',聽:'听',記:'记'};
  const clean = s => Array.from(s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,''), c => pairs[c] || c);
  const a=clean(text),b=clean(heard);
  const dp = Array(b.length+1).fill(0);
  for (const x of a) {
    let prev=0;
    for(let i=1;i<=b.length;i++) {
      const old=dp[i];
      dp[i]=x===b[i-1]?prev+1:Math.max(dp[i],dp[i-1]);
      prev=old;
    }
  }
  return dp[b.length]/Math.max(1,a.length,b.length);
}

export function chooseRecipe(rows) {
  const groups=Object.entries(Object.groupBy(rows,r=>r.variant)).map(([key,items])=>{
    const sorted=items.toSorted((a,b)=>a.sentence-b.sentence);
    if(sorted.length!==3 || sorted.some((r,i)=>r.sentence!==i)) throw Error('样本不完整');
    return {variant:Number(key),train:summarizeTakes(sorted.slice(0,2)),
      validation:summarizeTakes(sorted.slice(2)),all:summarizeTakes(sorted)};
  });
  const base=groups.find(g=>g.variant===0);
  if(!base)throw Error('缺少基准');
  const identity=g=>(2*g.eres+g.cam)/3;
  // Select using just the first two utterances. Do not search the holdout for another winner.
  const best=groups.filter(g=>g.variant!==0 && g.train.eligible &&
      identity(g.train)>=identity(base.train) && g.train.score>base.train.score)
    .sort((a,b)=>b.train.score-a.train.score)[0];
  const use=best && best.validation.eligible && best.all.score>base.all.score &&
    identity(best.validation)>=identity(base.validation)-0.015 &&
    identity(best.all)>identity(base.all) && best.all.eres>=base.all.eres &&
    best.all.coverage>=base.all.coverage && best.all.mos>=base.all.mos-0.05;
  return {selected:use?best.variant:0,nominee:best?.variant??null,groups};
}

import { decayedAffinity } from './relations.js';
import { isDeepStrictEqual } from 'node:util';

const fields={trust:'信任',familiarity:'熟悉',intimacy:'亲密',respect:'尊重',comfort:'舒适',disappointment:'失望'};
const media={voice:'语音',sing:'唱歌',art:'绘图',sticker:'表情'};
const stages={steady:'平稳',hurt:'受伤',apologized:'已道歉',rebuilding:'重建中'};
const blocked=u=>new Set([...(u?.episodes?.muted||[]),...(u?.episodes?.items||[]).filter(m=>m.status==='blocked').map(m=>m.type)]);

export function undoDiff(a,b) {
  if (isDeepStrictEqual(structuredClone(a),structuredClone(b))) return null;
  const details=[], reopened=[];
  function change(label,from,to) {
    if (from!==to) details.push(label+' '+from+' → '+to);
  }
  for (const [k,label] of Object.entries(fields)) change(label,a?.bond?.[k]??0,b?.bond?.[k]??0);
  change('修复',stages[a?.repair?.stage]||'平稳',stages[b?.repair?.stage]||'平稳');
  change('关系记忆',a?.bond?.memories?.length||0,b?.bond?.memories?.length||0);
  change('经历',a?.episodes?.items?.length||0,b?.episodes?.items?.length||0);
  change('成长积分',Number(a?.growth?.score||0).toFixed(2),Number(b?.growth?.score||0).toFixed(2));
  function boundary(name,x,y) {
    if (!!x===!!y) return;
    details.push(name+(x?'：解除限制':'：禁止'));
    if (x) reopened.push(name);
  }
  for (const [k,label] of Object.entries(media)) boundary(label,a?.mediaLimits?.[k],b?.mediaLimits?.[k]);
  boundary('主动关心',a?.episodes?.noFollow,b?.episodes?.noFollow);
  const old=blocked(a),next=blocked(b);
  for (const k of new Set([...old,...next])) {
    const label=({exam:'考试',interview:'面试',competition:'比赛',rehab:'康复',creation:'创作',promise:'约定'})[k]||k;
    boundary('跟进'+label,old.has(k),next.has(k));
  }
  return {userId:(a||b).userId,before:[a?.affinity||0,a?.score||0],after:[b?.affinity||0,b?.score||0],details,reopened};
}

// 仅纠正两项分值及其时钟、额度，不撤销用户设置、经历、关系维度与冲突历史。
export function correctedScores(a,b,cfg) {
  if (!a || String(a.userId)===String(cfg.ownerQQ)) return a;
  const out={...a,score:b?.score??0,affinity:b?decayedAffinity(b.affinity,b.lastAt,a.lastAt,cfg.relationDecayDays):0,gainToday:b?.gainToday??0};
  for (const k of ['scoreAt','gainDay']) if (b?.[k]!=null) out[k]=b[k];
  if (out.affinity===a.affinity && out.score===a.score && out.gainToday===(a.gainToday??0)) return a;
  return out;
}

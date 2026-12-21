import {lockOwnerRecords} from '../emotion/relations.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeEmotionStore, emotionKey } from '../emotion.js';

function directory(root,key) {
  if (!root || !/^group:\d{1,20}$/.test(key)) throw Error('无效群组');
  return path.join(root,'emotion-versions',key.slice(6));
}
export function versions(root,key) {
  if (!root) return [];
  const dir = directory(root,key);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(s=>/^\d{13}-[a-f0-9-]{36}\.json$/.test(s))
    .sort().reverse().map(id=>({id,at:Number(id.slice(0,13))}));
}
function select(store,key) {
  return {version:'3.4',key,convs:store.convs[key] ? {[key]:store.convs[key]} : {},
    users:Object.fromEntries(Object.entries(store.users).filter(([id,u])=>
      u.convKey===key && id===emotionKey(key,u.userId)))};
}
export function exportGroup(store,key,redact) {
  const copy = structuredClone(select(store,key));
  for (const u of Object.values(copy.users)) {
    u.name = redact(u.name);
    u.strikes = (u.strikes||[]).map(({at,weight})=>({at,weight}));
    for (const m of [...(u.episodes?.items||[]),...(u.bond?.memories||[])]) m.summary = redact(m.summary);
  }
  return copy;
}
function backup(root,store,key) {
  const dir = directory(root,key);
  fs.mkdirSync(dir,{recursive:true});
  const id = Date.now()+'-'+randomUUID()+'.json';
  const dest = path.join(dir,id);
  fs.writeFileSync(dest+'.tmp',JSON.stringify(select(store,key)),{flag:'wx',mode:0o600});
  fs.renameSync(dest+'.tmp',dest);
  for (const v of versions(root,key).slice(20)) fs.unlinkSync(path.join(dir,v.id));
  return id;
}
export function archiveAction(deps,key,body) {
  const {STATE_DIR:root,emotionStore:store} = deps;
  if (body.action==='export') return {ok:true,data:exportGroup(store,key,deps.redactSensitiveText)};
  if (body.action==='backup') return {ok:true,id:backup(root,store,key)};
  if (body.action!=='restore' || body.confirm!==true || !versions(root,key).some(v=>v.id===body.id))
    throw Error('无效版本');
  const raw = JSON.parse(fs.readFileSync(path.join(directory(root,key),body.id),'utf8'));
  if (!['3.1','3.2','3.3','3.4'].includes(raw.version) || raw.key!==key || !raw.users || !raw.convs ||
      Object.keys(raw.convs).some(k=>k!==key) ||
      Object.entries(raw.users).some(([id,u])=>u.convKey!==key || id!==emotionKey(key,u.userId))) throw Error('备份不匹配');
  // 基于旧快照生成的版本必须在同一份群状态上恢复，防止覆盖期间新到的互动。
  if (body.basedOn!==undefined) {
    if (!versions(root,key).some(v=>v.id===body.basedOn)) throw Error('缺少基准版本');
    const base=fs.readFileSync(path.join(directory(root,key),body.basedOn),'utf8');
    if (JSON.stringify(select(store,key))!==base) throw Error('群状态已变更');
  }
  const restored = normalizeEmotionStore(raw);
  const previous = select(store,key);
  const safety = backup(root,store,key);
  function replace(source) {
    for (const [id,u] of Object.entries(store.users)) if (u.convKey===key) delete store.users[id];
    Object.assign(store.users,source.users);
    delete store.convs[key];
    Object.assign(store.convs,source.convs);
  }
  const replay=deps.emotionReplay.snapshot();
  replace(restored);
  lockOwnerRecords(store,deps.cfg?.ownerQQ);
  deps.emotionReplay.clear(key);
  try {
    deps.saveEmotionStore();
    if (!deps.flushEmotionStore()) throw Error('写入失败');
  } catch (err) { replace(previous); deps.emotionReplay.restore(replay); throw err; }
  return {ok:true,safety};
}

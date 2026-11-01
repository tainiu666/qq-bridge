const fs = require('fs');
const P = 'E:/qq-bridge/src/bridge.js';
let src = fs.readFileSync(P, 'utf8');
const ts = new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(P, P + '.bak-scopeunread-' + ts);
let n = 0;

function replaceBlock(text, header, newText) {
  const i = text.indexOf(header);
  if (i < 0) throw new Error('not found: ' + header.slice(0, 60));
  let j = text.indexOf('{', i);
  let depth = 0, k = j;
  for (; k < text.length; k++) {
    const ch = text[k];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { k++; break; } }
  }
  return text.slice(0, i) + newText + text.slice(k);
}

const fnHeader = '  function scopeOwnerFor(key, reason) {';
const newFn = [
  '  function scopeOwnerFor(key, reason) {',
  '    // 【判定改进】唤醒对象以「未读队列」为准：未读里最后一条非自己消息，才是这一轮要回的人。',
  '    // 旧版只看 recentMessages（含已处理的历史），暂存/合并补发时经常取到上一条（往往是管理员），',
  '    // 于是群友触发也判成 owner、群友槽 #guest 永远建不起来。',
  '    if (String(reason ?? "").startsWith("selfstudy")) return false;',
  '    try {',
  '      const st = getSocialV2State(key);',
  '      const seq = wakeReasonSeq(reason);',
  '      const trig = seq ? findV2MessageBySeq(st, seq) : null;',
  '      if (trig) return !!trig.isOwner;',
  '      const newestIncoming = (list) => [...(Array.isArray(list) ? list : [])]',
  '        .reverse().find((m) => m && !m.isSelf);',
  '      const fromUnread = newestIncoming(st.unread);',
  '      if (fromUnread) return !!fromUnread.isOwner;',
  '      const fromRecent = newestIncoming(st.recentMessages);',
  '      return !!fromRecent?.isOwner;',
  '    } catch {',
  '      return false;',
  '    }',
  '  }'
].join('\n');
src = replaceBlock(src, fnHeader, newFn); n++;

const sigOld = '  function buildWakePromptV2(key, reason) {';
const sigNew = '  function buildWakePromptV2(key, reason, forcedScopeOwner = null) {';
if (!src.includes(sigOld)) throw new Error('sig not found');
src = src.replace(sigOld, sigNew); n++;

const ownerOld = '    const scopeOwner = scopeOwnerFor(key, reason);';
const ownerNew = '    const scopeOwner = typeof forcedScopeOwner === "boolean" ? forcedScopeOwner : scopeOwnerFor(key, reason);';
if (!src.includes(ownerOld)) throw new Error('owner line not found');
src = src.replace(ownerOld, ownerNew); n++;

const callOld = '    const promptText = buildWakePromptV2(key, reason);';
const callNew = '    const wakeScopeOwner = scopeOwnerFor(key, reason);' + '\n' + '    const promptText = buildWakePromptV2(key, reason, wakeScopeOwner);';
if (!src.includes(callOld)) throw new Error('call site not found');
src = src.replace(callOld, callNew); n++;

const scopeOld = "const wakeScope = String(reason ?? '').startsWith('selfstudy') ? 'study' : scopeOwnerFor(key, reason) ? 'owner' : 'guest';";
const scopeNew = "const wakeScope = String(reason ?? '').startsWith('selfstudy') ? 'study' : wakeScopeOwner ? 'owner' : 'guest';";
if (!src.includes(scopeOld)) throw new Error('scope line not found');
src = src.replace(scopeOld, scopeNew); n++;

const rebuildOld = '      promptText = buildWakePromptV2(key, opts.wakeReason);';
const rebuildNew = '      promptText = buildWakePromptV2(key, opts.wakeReason, typeof opts?.scope === "string" ? opts.scope === "owner" : null);';
if (!src.includes(rebuildOld)) throw new Error('rebuild not found');
src = src.replace(rebuildOld, rebuildNew); n++;

fs.writeFileSync(P, src, 'utf8');
console.log('CHANGES', n);
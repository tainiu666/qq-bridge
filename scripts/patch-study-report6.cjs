const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyreport6-' + Date.now() + '.js', s);
let lines = s.split(NL);
const start = lines.findIndex((l) => l.includes('function notifyStudyStartV2'));
const end = lines.findIndex((l) => l.includes('function defaultCookiesFileFor'));
console.log('range', start + 1, end + 1);
let n = 0;
for (let i = start; i < end; i += 1) {
  if (lines[i].trim() === '} catch {}') {
    n += 1;
    lines[i] = "    } catch (error) { log('[studyreport] 发送异常:', error?.message ?? error); }";
  }
  if (lines[i].includes("sendToQQ('private:' + ownerQQ, '自习时间到了")) {
    lines[i] = lines[i] + NL + "      log('[studyreport] 已发送自习开始报备 -> private:' + ownerQQ);";
    n += 1;
  }
  if (lines[i].includes("sendToQQ('private:' + ownerQQ, '自习汇报：'")) {
    lines[i] = lines[i] + NL + "      log('[studyreport] 已发送自习汇报 -> private:' + ownerQQ);";
    n += 1;
  }
}
console.log('patched', n);
fs.writeFileSync(p, lines.join(NL));
console.log('DONE');
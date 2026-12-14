/**
 * 语音队列的持久化边界。
 *
 * 这些函数只处理文件快照和跨进程授权判断，不读取桥接状态，也不发送消息。
 * 桥接负责提供 fs、当前账号、会话绑定和模式判断，语音队列负责调用它们。
 */
import { readJsonBoundedFile } from './bounded-json.js';

/**
 * 语音出站队列的持久化实现（state/voice-outbox.json）。
 * 读写整份有界快照，写入采用同目录临时文件加原子替换。
 */
export function createVoiceOutboxStore({ file, fs: fsLike, maxBytes = 256 * 1024, log = () => {} } = {}) {
  const read = () => {
    const parsed = readJsonBoundedFile(file, fsLike, maxBytes);
    const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.jobs) ? parsed.jobs : []);
    return rows.filter((row) => row && typeof row === 'object');
  };
  const write = (rows) => {
    const tmp = file + '.tmp';
    try {
      const list = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row === 'object');
      let payload = JSON.stringify({ v: 1, at: Date.now(), jobs: list });
      if (Buffer.byteLength(payload) > maxBytes) {
        const unfinished = list.filter((row) => ['queued', 'synthesizing', 'sending'].includes(row.status));
        payload = JSON.stringify({ v: 1, at: Date.now(), jobs: unfinished });
        if (Buffer.byteLength(payload) > maxBytes) throw new Error('待发语音超过队列文件容量');
      }
      const fd = fsLike.openSync(tmp, 'w');
      try {
        fsLike.writeSync(fd, payload);
        try { fsLike.fsyncSync(fd); } catch {}
      } finally {
        fsLike.closeSync(fd);
      }
      fsLike.renameSync(tmp, file);
      return true;
    } catch (error) {
      try { fsLike.unlinkSync(tmp); } catch {}
      log('[voice] 写队列状态失败（本次发送会因此被放弃）：' + String(error && error.message ? error.message : error).slice(0, 160));
      return false;
    }
  };
  return { read, write };
}

/** 语音任务「还能不能发」的判定（纯函数，无 IO）。 */
export function voiceJobAuthorized(job, { account = null, workspaceEpoch = null, binding = null, allowSend = null } = {}) {
  if (!job || typeof job !== 'object' || !job.key) return { ok: false, reason: '任务不完整' };
  if (job.account != null && account != null && String(job.account) !== String(account)) {
    return { ok: false, reason: '机器人账号已变化' };
  }
  if (job.workspaceEpoch != null && workspaceEpoch != null && Number(job.workspaceEpoch) !== Number(workspaceEpoch)) {
    return { ok: false, reason: '工作区已重置' };
  }
  if (job.binding != null && binding != null && String(job.binding) !== String(binding)) {
    return { ok: false, reason: '会话绑定已变化' };
  }
  if (typeof allowSend === 'function') {
    let allowed = false;
    try { allowed = allowSend() === true; } catch { allowed = false; }
    if (!allowed) return { ok: false, reason: '当前模式不允许发送' };
  }
  return { ok: true, reason: '' };
}

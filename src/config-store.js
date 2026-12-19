// ── 原子文件 / JSON 配置读写工具（从 bridge.js 抽出） ────────────────────────
// 纯 fs/path/crypto 依赖，无模块级状态；行为、错误文案、持久化格式与抽出前一致。
//   · readJsonSafe：兼容 UTF-8 BOM；required=true 时读取/解析失败直接抛错（启动必需配置 fail-fast）。
//   · renameWithRetry：Windows 上 rename 覆盖被占用目标会 EPERM/EBUSY/EACCES，退避重试至多 attempts 次。
//   · atomicWrite*：同目录随机临时名（pid + 随机字节）→ 0600 → 写入 → fsync → rename；失败清理临时文件。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
export function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
 * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
 * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
 */
// 【2026-11-18 修·P2】退避从 4 次×40ms 递减到 3 次×25ms：调用点大多在收发消息热路径上，
// 同步 Atomics.wait 期间整个事件循环是停的（最长 ~400ms 会让 QQ 心跳和事件流一起卡住）。
export function renameWithRetry(from, to, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置，也避免固定临时名被并发/符号链接攻击利用。
export function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    // 【2026-11-18 修·P2】原来 writeFileSync 之后直接 rename：rename 只保证「目录项原子替换」，
    // 不保证数据已经落盘 —— 断电/掉盘时可能留下 0 字节或半截的 social-v2.json。
    // 这里显式 fsync 再 rename（状态文件都是 KB~百 KB 级，一次 flush 的代价可以接受）。
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8' });
    try { fs.fsyncSync(fd); } catch { /* 有些文件系统/网络盘不支持 fsync，退化为原行为 */ }
    fs.closeSync(fd);
    fd = null;
    renameWithRetry(tmp, file);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    // 失败时别把随机名临时文件留在 state/ 里当垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 【2026-11-18 修·P2】给「调用方已经有序列化好的文本」用的原子写：
// social-v2.json 原来先 JSON.stringify 一次做对比、再让 atomicWriteJson 序列化第二遍，
// 几百 KB 的对象每次状态变更都要双份序列化，全在消息热路径上。
export function atomicWriteTextSynced(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, text, { encoding: 'utf8' });
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fd = null;
    renameWithRetry(tmp, file);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子写文本文件。
export function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameWithRetry(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

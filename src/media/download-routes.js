// 模型下载任务路由：独立持有内存 job 账本、并发配额、超时和回执生命周期。
// 鉴权与会话判定由桥接注入，路由模块不直接触碰 QQ、配置或会话存储。
import { spawn as nodeSpawn } from 'node:child_process';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';

export const DOWNLOAD_MODEL_TYPES = Object.freeze([
  'checkpoints', 'loras', 'vae', 'text_encoders', 'diffusion_models', 'unet', 'clip',
  'clip_vision', 'upscale_models', 'controlnet', 'embeddings', 'style_models', 'model_patches',
]);
export const DOWNLOAD_MAX_RUNNING = 2;
export const DOWNLOAD_MAX_JOBS = 30;
export const DOWNLOAD_MAX_VISIBLE_JOBS = 10;
export const DOWNLOAD_TAIL_LIMIT = 40;
export const DOWNLOAD_CLOSE_GRACE_MS = 5000;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

const MODEL_TYPES = new Set(DOWNLOAD_MODEL_TYPES);
const DOWNLOAD_SCRIPT = 'E:/program/comfy-model-dl.sh';
const DOWNLOAD_CWD = 'E:/program';
const DEFAULT_MODELS_ROOT = 'F:/Comfy-Desktop/ComfyUI-Shared/models';

export function createDownloadRoutes(deps = {}) {
  const cfg = deps.cfg || {};
  const spawn = typeof deps.spawn === 'function' ? deps.spawn : nodeSpawn;
  const fs = deps.fs || nodeFs;
  const path = deps.path || nodePath;
  const os = deps.os || nodeOs;
  const sendToQQ = typeof deps.sendToQQ === 'function' ? deps.sendToQQ : async () => {};
  const agentTokenOk = typeof deps.agentTokenOk === 'function' ? deps.agentTokenOk : () => false;
  const isLiveAgentToken = typeof deps.isLiveAgentToken === 'function' ? deps.isLiveAgentToken : () => false;
  const v2SessionAllowed = typeof deps.v2SessionAllowed === 'function' ? deps.v2SessionAllowed : () => false;
  const normalizeConvKeyInput = typeof deps.normalizeConvKeyInput === 'function'
    ? deps.normalizeConvKeyInput
    : (value) => String(value ?? '').trim();
  const logger = typeof deps.logger === 'function' ? deps.logger : (typeof deps.log === 'function' ? deps.log : () => {});
  const scheduleTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const cancelTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
  const jobs = [];

  const writeLog = (...args) => {
    try { logger(...args); } catch { /* 回执和清理不因日志实现异常而中断 */ }
  };
  const normalizeKey = (value) => normalizeConvKeyInput(value);
  const modelsRootForDownload = () => cfg.comfyModelsDir
    || (cfg.loraDir ? path.dirname(String(cfg.loraDir)) : '');
  const modelsRootForReceipt = () => cfg.comfyModelsDir
    || (cfg.loraDir ? path.dirname(String(cfg.loraDir)) : DEFAULT_MODELS_ROOT);

  async function handleStart({ req, readBody, sendJson }) {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const source = String(body.source ?? '').trim();
    const type = String(body.type ?? '').trim();
    const filename = String(body.filename ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeKey(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!MODEL_TYPES.has(type)) { sendJson({ ok: false, error: `type 不支持：${type}（可用：${DOWNLOAD_MODEL_TYPES.join('/')}）` }, 400); return; }
    if (!/^(hf:|gh:|https?:\/\/)/i.test(source)) { sendJson({ ok: false, error: 'source 必须是 hf:owner/repo/文件名、gh:owner/repo/... 或 http(s) 链接' }, 400); return; }
    if (!agentToken || !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    const runningCount = jobs.filter((job) => job.state === 'running').length;
    if (runningCount >= DOWNLOAD_MAX_RUNNING) { sendJson({ ok: false, error: `已有 ${runningCount} 个下载在跑，等一个结束再来` }, 429); return; }
    let name = (filename || source.split('/').pop() || 'download.bin').replace(/[^\w.\-()+@ ]+/g, '_').trim();
    if (!name || name === '.' || name === '..') { sendJson({ ok: false, error: '文件名不合法' }, 400); return; }
    const bashCandidates = [
      path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', '@dsh-ops', 'bash-win32-x64', 'bin', 'bash.exe'),
      'C:/Program Files/Git/bin/bash.exe',
    ];
    const bash = bashCandidates.find((candidate) => fs.existsSync(candidate)) || 'bash';
    const release = deps.downloadBudget?.tryAcquire();
    if (deps.downloadBudget && !release) {
      sendJson({ ok: false, error: '下载资源已满，请稍后重试' }, 429);
      return;
    }
    const job = { id: `dl-${Date.now()}`, key, type, source, filename: name, state: 'running', startedAt: Date.now(), tail: [] };
    jobs.unshift(job);
    if (jobs.length > DOWNLOAD_MAX_JOBS) jobs.pop();
    let child;
    try {
      const modelsDirForDl = modelsRootForDownload();
      child = spawn(bash, [DOWNLOAD_SCRIPT, type, source, name], {
        cwd: DOWNLOAD_CWD,
        windowsHide: true,
        env: modelsDirForDl ? { ...process.env, COMFY_MODELS_DIR: String(modelsDirForDl) } : process.env,
      });
    } catch (error) {
      release?.();
      job.state = 'failed';
      job.finishedAt = Date.now();
      sendJson({ ok: false, error: `起不来下载进程：${error?.message ?? error}` }, 500);
      return;
    }
    let closed = false;
    let dlTimer = null;
    let closeTimer = null;
    if (typeof child?.on === 'function') {
      // spawn 失败时 Node 走异步 error 事件；必须监听，否则会打挂整个桥接进程。
      child.on('error', (error) => {
        if (closed || job.timeout) return;
        release?.();
        if (job.state === 'running') {
          job.state = 'failed';
          job.finishedAt = Date.now();
        }
        if (dlTimer) { try { cancelTimer(dlTimer); } catch { /* 已触发或已清理 */ } }
        writeLog('[下载] 下载子进程启动失败:', error?.message ?? error);
      });
    }
    job.pid = child?.pid;
    dlTimer = scheduleTimer(() => {
      if (closed || job.state !== 'running') return;
      if (release) {
        closeTimer = scheduleTimer(() => {
          if (closed) return;
          release();
          writeLog('[下载] 未收到 close，兜底释放配额', job.id);
        }, DOWNLOAD_CLOSE_GRACE_MS);
        closeTimer?.unref?.();
      }
      job.state = 'failed';
      job.finishedAt = Date.now();
      job.timeout = true;
      writeLog(`[下载] ${job.id} 超时 ${Math.round(DOWNLOAD_TIMEOUT_MS / 60000)} 分钟未完成，已请求终止`);
      try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
    }, DOWNLOAD_TIMEOUT_MS);
    try { dlTimer?.unref?.(); } catch { /* 假定时器可能不提供 unref */ }
    const keep = (data) => { job.tail.push(String(data)); if (job.tail.length > DOWNLOAD_TAIL_LIMIT) job.tail.shift(); };
    child?.stdout?.on?.('data', keep);
    child?.stderr?.on?.('data', keep);
    if (typeof child?.on === 'function') {
      child.on('close', async (code) => {
        if (closed) return;
        closed = true;
        if (closeTimer) cancelTimer(closeTimer);
        release?.();
        try { cancelTimer(dlTimer); } catch { /* 定时器已触发 */ }
        if (job.state === 'running') {
          job.state = code === 0 ? 'done' : 'failed';
          job.finishedAt = Date.now();
        } else if (!job.finishedAt) {
          job.finishedAt = Date.now();
        }
        const ok = job.state === 'done';
        const modelsRoot = modelsRootForReceipt();
        const target = path.join(modelsRoot, type, name);
        let sizeText = '';
        try { sizeText = `${Math.round(fs.statSync(target).size / 1048576)}MB`; } catch { /* 没下下来 */ }
        const secs = Math.round((job.finishedAt - job.startedAt) / 1000);
        const msg = ok
          ? `✅ 下好了：${name}（${sizeText}，${secs}s），已放进 models/${type}`
          : `❌ 下载失败（${secs}s）：${name}。日志尾部：${job.tail.slice(-3).join(' ').slice(-240)}`;
        writeLog(`[下载] ${job.id} ${ok ? '成功' : '失败'} ${type}/${name} ${sizeText}`);
        try { await sendToQQ(key, msg); } catch (error) { writeLog(`[下载] 回执发送失败: ${error?.message ?? error}`); }
      });
    }
    sendJson({ ok: true, jobId: job.id, note: `开始下载 ${name} → models/${type}（慢会自动换源）` });
  }

  async function handleStatus({ req, url, sendJson }) {
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    if (!agentToken || !isLiveAgentToken(agentToken)) { sendJson({ ok: false, error: '需要有效的会话令牌' }, 403); return; }
    // 状态读取必须绑定会话；未传 key 时保留原有不筛选语义。
    const reqKey = String(url.searchParams.get('key') ?? '').trim();
    if (reqKey) {
      const normalized = normalizeKey(reqKey);
      if (!agentTokenOk(normalized, agentToken) || !v2SessionAllowed(normalized)) {
        sendJson({ ok: false, error: '该会话不可用' }, 403); return;
      }
    }
    const mine = reqKey
      ? jobs.filter((job) => !job.key || normalizeKey(job.key) === normalizeKey(reqKey))
      : jobs;
    sendJson({
      ok: true,
      jobs: mine.slice(0, DOWNLOAD_MAX_VISIBLE_JOBS).map((job) => ({
        id: job.id, state: job.state, type: job.type, filename: job.filename,
        startedAt: job.startedAt, finishedAt: job.finishedAt || null,
      })),
    });
  }

  return { handleStart, handleStatus, jobs };
}

export function registerDownloadRoutes(on, deps = {}) {
  if (typeof on !== 'function') throw new TypeError('registerDownloadRoutes 需要 router.on');
  const routes = createDownloadRoutes(deps);
  on('POST', '/api/download/start', routes.handleStart);
  on('GET', '/api/download/status', routes.handleStatus);
  return routes;
}

// 媒体缓存启动/定时清理（从 bridge.js main() 拆出）：只删超过保留期且不在待发队列里的临时文件。
export function createMediaCacheCleanup({ root, stateDir, fs, path, log = () => {}, biliCoversDir, keepMs = 24 * 60 * 60 * 1000 } = {}) {
  const MEDIA_CACHE_KEEP_MS = 24 * 60 * 60 * 1000;
  function mediaCacheTargets() {
    return [
      { dir: path.join(stateDir, 'bili'), label: 'B站视频' },
      { dir: biliCoversDir(path.join(stateDir, 'bili')), label: 'B站视频封面' },
      { dir: path.join(stateDir, 'asr', 'inbox'), label: '语音转写' },
      { dir: path.join(root, 'audio', 'tts'), label: 'TTS合成' },
      { dir: path.join(stateDir, 'browse-shots'), label: '刷站截图' },
      { dir: path.join(stateDir, 'gallery-cache'), label: '图集下载' },
      { dir: path.join(stateDir, 'gif-cache'), label: 'GIF 转码' },
      // refs/pick 里用户 stage 的素材不能动，只清理 QA 生成的临时拼版/预筛图
      { dir: path.join(root, 'refs', 'pick'), label: 'QA 临时拼版',
        filter: /^(?:prescreen_|audit_|compare_)[^\\/]+\.(?:jpg|jpeg|png)$/i }
    ];
  }
  function cleanupMediaCachesV2() {
    const cutoff = Date.now() - MEDIA_CACHE_KEEP_MS;
    const protectedFiles = new Set();
    try {
      const pending = JSON.parse(fs.readFileSync(path.join(stateDir, 'pending-video.json'), 'utf8'));
      for (const item of Array.isArray(pending?.items) ? pending.items : []) {
        const file = String(item?.file || '').trim();
        if (file) protectedFiles.add(path.resolve(file));
      }
    } catch {}
    let removed = 0;
    let freed = 0;
    const detail = [];
    for (const t of mediaCacheTargets()) {
      let n = 0;
      let b = 0;
      try {
        if (!fs.existsSync(t.dir)) continue;
        for (const name of fs.readdirSync(t.dir)) {
          if (t.filter && !t.filter.test(name)) continue;
          const p = path.join(t.dir, name);
          try {
            const st = fs.statSync(p);
            if (!st.isFile() || st.mtimeMs >= cutoff || protectedFiles.has(path.resolve(p))) continue;
            b += st.size;
            fs.unlinkSync(p);
            n++;
          } catch {}
        }
      } catch {}
      if (n) { removed += n; freed += b; detail.push(t.label + ' ' + n + ' 个/' + (b / 1048576).toFixed(1) + 'MB'); }
    }
    if (removed) log('[缓存] 已清理超过 1 天的媒体缓存：' + detail.join('，'));
    return { removed, freed };
  }

  return { mediaCacheTargets, cleanupMediaCachesV2 };
}

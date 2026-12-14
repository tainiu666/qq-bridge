/** 有界读 JSON：文件缺失、超大、坏 JSON 都是「读不到」，绝不抛错。 */
export function readJsonBoundedFile(file, fsLike, maxBytes = 512 * 1024) {
  try {
    const st = fsLike.statSync(file);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const text = fsLike.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

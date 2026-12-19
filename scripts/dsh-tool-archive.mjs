// 只读桌面安装包中的 DSH 登记源码，避免解包到工作区或执行安装包脚本。
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export function scanDshArchive(file, visitPackage, visitFile) {
  const fd = fs.openSync(file, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    function read(offset, size) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size)
          || size < 0 || size > 32 * 1024 * 1024 || offset + size > fileSize) {
        throw new Error('DSH ASAR 数据范围异常');
      }
      const bytes = Buffer.alloc(size);
      if (fs.readSync(fd, bytes, 0, size, offset) !== size) throw new Error('DSH ASAR 读取不完整');
      return bytes;
    }

    // Electron ASAR 的两段 pickle 分别给出索引块长度、JSON 长度，文件偏移相对数据区。
    const header = read(0, 16);
    const dataStart = 8 + header.readUInt32LE(4);
    const indexSize = header.readUInt32LE(12);
    if (header.readUInt32LE(0) !== 4 || dataStart < 16 + indexSize || dataStart > fileSize) {
      throw new Error('DSH ASAR 索引头异常');
    }
    const index = JSON.parse(read(16, indexSize).toString('utf8'));
    const packages = index.files?.dsh?.files?.node_modules?.files?.['@deepseek-ai']?.files;
    if (!packages?.['dsh-brand']) throw new Error('安装包缺少 DSH 工具目录或 dsh-brand');

    function contents(entry) {
      const position = Number(entry?.offset);
      if (entry?.unpacked || entry?.link || !Number.isSafeInteger(position) || position < 0) {
        throw new Error('DSH 包含外置或无效的登记文件，请指定完整的 DSH_TOOL_PACKAGES 目录');
      }
      const bytes = read(dataStart + position, entry.size);
      const integrity = entry.integrity;
      if (integrity && (integrity.algorithm !== 'SHA256'
          || createHash('sha256').update(bytes).digest('hex') !== integrity.hash)) {
        throw new Error('DSH ASAR 文件摘要校验失败');
      }
      return bytes.toString('utf8');
    }

    function walk(pkg, dir, depth) {
      for (const [name, entry] of Object.entries(dir.files ?? {})) {
        if (name === 'node_modules' || name === '.git') continue;
        if (entry.files) {
          if (depth < 5) walk(pkg, entry, depth + 1);
        } else {
          visitFile(name, pkg, () => contents(entry));
        }
      }
    }
    const brand = JSON.parse(contents(packages['dsh-brand'].files['package.json']));
    if (brand.name !== '@deepseek-ai/dsh-brand' || !brand.version) throw new Error('DSH 版本信息异常');
    for (const [pkg, dir] of Object.entries(packages)) {
      if (!pkg.startsWith('dsh-')) continue;
      visitPackage(pkg);
      walk(pkg, dir, 0);
    }
    return brand.version;
  } finally {
    fs.closeSync(fd);
  }
}

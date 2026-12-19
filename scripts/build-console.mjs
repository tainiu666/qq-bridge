import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rollup } from '@rollup/wasm-node';

const source = fileURLToPath(new URL('../src/console-ui/', import.meta.url));
const target = fileURLToPath(new URL('../public/console.html', import.meta.url));
const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

async function bundleScript() {
  const bundle = await rollup({
    input: path.join(source, 'main.js'),
    onwarn(warning) { throw new Error(warning.message); },
  });
  try {
    const { output } = await bundle.generate({ format: 'iife', indent: false });
    if (output.length !== 1 || output[0].type !== 'chunk') {
      throw new Error('控制台必须打包为单个内联脚本');
    }
    const code = output[0].code.replace(/\r\n/g, '\n');
    if (/<\/script\b/i.test(code)) throw new Error('控制台脚本含有未转义的结束标签');
    return code.trimEnd();
  } finally {
    await bundle.close();
  }
}

export async function renderConsole() {
  const script = await bundleScript();
  const template = read(path.join(source, 'index.html'));
  const include = /^<!-- include (main\.js|styles\/[\w-]+\.css|views\/[\w-]+\.html) -->$/gm;
  const html = template.replace(include, (_, file) => {
    if (file === 'main.js') return script;
    return read(path.join(source, file)).trimEnd();
  });
  if (html.includes('<!-- include ') || !html.includes(script)) {
    throw new Error('请检查 src/console-ui/index.html 的引用');
  }
  return html;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const html = await renderConsole();
  const check = process.argv.includes('--check');
  const previous = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const output = html.replace(/\n/g, '\r\n');
  if (previous === output || (check && previous.replace(/\r\n/g, '\n') === html)) {
    console.log('控制台源码与 public/console.html 一致');
  } else if (check) {
    throw new Error('控制台产物需要更新，请运行 npm run build:console');
  } else {
    const temp = target + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(temp, output);
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    console.log('已生成 public/console.html');
  }
}

// 可选 WebR 入口，放在 bank 以外。仅为 Windows 上的 WebR worker 修正盘符 URL。
// Windows 调用时通过 --import 预载本文件，使 worker 也能获得相同的模块解析规则。
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

if (process.platform === 'win32') {
  registerHooks({ resolve(specifier, context, next) {
    if (/^[a-z]:[\\/]/i.test(specifier) && /[\\/]webr[\\/]dist[\\/]R\.js$/.test(specifier)) {
      return next(pathToFileURL(specifier).href, context);
    }
    return next(specifier, context);
  } });
}

export async function webR(program, prefix) {
  const pkg = path.resolve(prefix, 'node_modules/webr');
  const { version } = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  const { WebR } = await import(pathToFileURL(path.join(pkg, 'dist/webr.mjs')).href);
  const instance = new WebR({ interactive: false });
  try {
    await instance.init();
    const r = await instance.evalRString('R.version.string');
    await instance.evalRVoid(program);
    const output = await instance.evalRString('result');
    return { version: r + ' / WebR ' + version, output };
  } finally { instance.close(); }
}

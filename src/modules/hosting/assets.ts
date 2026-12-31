import { extname } from 'node:path/posix';
import { DomainError } from '../../errors.ts';
import type { MatchedApp } from '../apps/model.ts';
import { assetBase, version } from '../apps/schema.ts';

export function requestPath(path: string) {
  if (path.includes('\0')) throw new DomainError('invalid', 'Invalid request path');
  return `/${path}`.replace(/\/+/g, '/');
}

export function assetUrl(app: MatchedApp, path: string, origins: readonly string[]): URL {
  const target = assetBase(app.url, origins);
  if (!target || !version.safeParse(app.version).success) {
    throw new DomainError('unavailable', 'App assets are not available');
  }

  // 路径只影响版本目录下的文件名，不能改变上游主机或跳出版本目录。
  let file = path.slice(app.prefix.length) || '/';
  if (/[\\\0]|%(2e|2f|5c|25|00)|(^|\/)\.{1,2}(\/|$)/i.test(file)) {
    throw new DomainError('invalid', 'Invalid asset path');
  }
  const extension = extname(file).toLowerCase();
  if (app.type === 'spa' && (!extension || extension === '.html')) {
    file = '/index.html';
  } else if (!extension) {
    file = `${file.replace(/\/$/, '')}/index.html`;
  }
  target.pathname = `${target.pathname.replace(/\/$/, '')}/${app.version}${file}`;
  return target;
}

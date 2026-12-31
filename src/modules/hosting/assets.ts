import { extname } from 'node:path/posix';
import { DomainError } from '../../errors.ts';
import type { MatchedApp } from '../apps/model.ts';
import { assetBase } from '../apps/schema.ts';
import { version } from '../apps/values.ts';

export function requestPath(path: string) {
  if (path.includes('\0')) throw new DomainError('invalid', 'Invalid request path');
  return `/${path}`.replace(/\/+/g, '/');
}

export function validatePath(path: string) {
  if (/[\\\0]|%(2e|2f|5c|25|00)|(^|\/)\.{1,2}(\/|$)/i.test(path)) {
    throw new DomainError('invalid', 'Invalid asset path');
  }
}

export function isPagePath(path: string) {
  const extension = extname(path).toLowerCase();
  return path.endsWith('/') || !extension || extension === '.html';
}

export function assetPath(app: MatchedApp, path: string) {
  return (app.preservePrefix ? path : path.slice(app.prefix.length)) || '/';
}

export function assetUrl(app: MatchedApp, path: string, origins: readonly string[]): URL {
  const target = assetBase(app.url, origins);
  if (!target || !version.safeParse(app.version).success) {
    throw new DomainError('unavailable', 'App assets are not available');
  }

  // 路径只影响版本目录下的文件名，不能改变上游主机或跳出版本目录。
  let file = assetPath(app, path);
  validatePath(file);
  if (app.type === 'spa' && isPagePath(file)) {
    file = '/index.html';
  } else if (file.endsWith('/') || !extname(file)) {
    file = `${file.replace(/\/$/, '')}/index.html`;
  }
  target.pathname = `${target.pathname.replace(/\/$/, '')}/${app.version}${file}`;
  return target;
}

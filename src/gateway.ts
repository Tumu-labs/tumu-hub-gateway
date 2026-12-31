import { extname } from 'node:path/posix';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { proxy } from 'hono/proxy';
import type { AppRepository, MatchedApp } from './apps/repository.ts';
import { assetBase, route, version } from './apps/schema.ts';
import type { Config } from './config.ts';

function host(c: Context) {
  return route.parse(c.req.header('host') ?? new URL(c.req.url).host).host;
}

function requestPath(path: string) {
  if (path.includes('\0')) throw new HTTPException(400, { message: 'Invalid request path' });
  return `/${path}`.replace(/\/+/g, '/');
}

export function assetUrl(app: MatchedApp, path: string, origins: string[]): URL {
  const target = assetBase(app.url, origins);
  if (!target || !version.safeParse(app.version).success) {
    throw new HTTPException(503, { message: 'App assets are not available' });
  }

  // 路径只影响版本目录下的文件名，不能改变上游主机或跳出版本目录。
  let file = path.slice(app.prefix.length) || '/';
  if (/[\\\0]|%(2e|2f|5c|25|00)|(^|\/)\.{1,2}(\/|$)/i.test(file)) {
    throw new HTTPException(400, { message: 'Invalid asset path' });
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

const routingHeader = /^(host|content-length|forwarded|x-real-ip|proxy-connection)$|^x-forwarded-/i;

async function forward(c: Context, url: URL, timeoutMs: number, kind: 'api' | 'asset') {
  const timeout = AbortSignal.timeout(timeoutMs);
  const request = c.req.raw;
  const traceId = c.get('requestId');
  try {
    const response = await proxy(url, {
      // 只有业务 API 接收用户的请求体和凭据。静态资源只转发条件请求、分段下载相关头。
      raw: kind === 'api' ? request : undefined,
      method: request.method,
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, timeout]),
      customFetch(upstream) {
        const headers = upstream.headers;
        if (kind === 'api') {
          for (const key of [...headers.keys()]) {
            if (routingHeader.test(key)) headers.delete(key);
          }
        } else {
          for (const key of ['if-none-match', 'if-range', 'range']) {
            const value = request.headers.get(key);
            if (value) headers.set(key, value);
          }
        }
        headers.set('X-Trace-ID', traceId);
        return fetch(upstream);
      },
    });
    response.headers.set('X-Trace-ID', traceId);
    if (kind === 'asset') {
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        await response.body?.cancel();
        throw new HTTPException(502, { message: 'Unexpected asset redirect' });
      }
      response.headers.delete('Set-Cookie');
      response.headers.set('Cache-Control', 'no-cache');
    }
    return response;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(timeout.aborted ? 504 : 502, { cause: error });
  }
}

export function gatewayRoutes(apps: AppRepository, config: Config) {
  const gateway = new Hono();
  const api = (c: Context) => {
    if (!config.apiOrigin) throw new HTTPException(503, { message: 'API proxy is disabled' });
    const incoming = new URL(c.req.url);
    // URL 规范化可能消去路径段，转发前再次确认目标仍在允许的路径下。
    if (!/^\/api(?:\/|$)|^\/oauth\/token\/?$/.test(incoming.pathname)) {
      return c.notFound();
    }
    const target = new URL(config.apiOrigin);
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    return forward(c, target, config.upstreamTimeoutMs, 'api');
  };
  gateway.all('/api/*', api);
  gateway.all('/oauth/token', api);

  gateway.get('/app-api/info', async (c) => {
    const path = c.req.header('base-url') ?? c.req.header('baseurl') ?? '/';
    const app = await apps.resolve(host(c), requestPath(path.split(/[?#]/)[0] ?? ''));
    c.header('Cache-Control', 'no-store');
    return c.json(app ? { name: app.name, id: app.appId, version: app.version ?? '' } : {});
  });
  gateway.all('/app-api/*', (c) => c.notFound());

  gateway.get('*', async (c) => {
    const path = requestPath(c.req.path);
    const app = await apps.resolve(host(c), path);
    if (!app) return c.notFound();
    return forward(c, assetUrl(app, path, config.assetOrigins), config.upstreamTimeoutMs, 'asset');
  });
  return gateway;
}

import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../../config.ts';
import { forward } from '../../http/proxy.ts';
import { route } from '../apps/schema.ts';
import type { AppService } from '../apps/service.ts';
import { assetUrl, requestPath } from './assets.ts';

function host(c: Context) {
  return route.parse(c.req.header('host') ?? new URL(c.req.url).host).host;
}

async function serveAsset(c: Context, url: URL, timeoutMs: number) {
  const headers = new Headers();
  for (const key of ['if-none-match', 'if-range', 'range']) {
    const value = c.req.header(key);
    if (value) headers.set(key, value);
  }
  const response = await forward(c, url, timeoutMs, { headers });
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'Unexpected asset redirect' });
  }
  response.headers.delete('Set-Cookie');
  response.headers.set('Cache-Control', 'no-cache');
  return response;
}

export function hostingRoutes(
  resolve: AppService['resolve'],
  config: Pick<Config, 'assetOrigins' | 'upstreamTimeoutMs'>,
) {
  const routes = new Hono();

  routes.get('/app-api/info', async (c) => {
    const path = c.req.header('base-url') ?? c.req.header('baseurl') ?? '/';
    const app = await resolve(host(c), requestPath(path.split(/[?#]/)[0] ?? ''));
    c.header('Cache-Control', 'no-store');
    return c.json(app ? { name: app.name, id: app.appId, version: app.version ?? '' } : {});
  });
  routes.all('/app-api/*', (c) => c.notFound());

  routes.get('*', async (c) => {
    const path = requestPath(c.req.path);
    const app = await resolve(host(c), path);
    if (!app) return c.notFound();
    return serveAsset(c, assetUrl(app, path, config.assetOrigins), config.upstreamTimeoutMs);
  });
  return routes;
}

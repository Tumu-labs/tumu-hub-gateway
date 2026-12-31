import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../../config.ts';
import { forward } from '../../http/proxy.ts';

export function apiProxyRoutes(config: Pick<Config, 'apiOrigin' | 'upstreamTimeoutMs'>) {
  const routes = new Hono();
  const handle = (c: Context) => {
    if (!config.apiOrigin) throw new HTTPException(503, { message: 'API proxy is disabled' });
    const incoming = new URL(c.req.url);
    // URL 规范化可能消去路径段，转发前再次确认目标仍在允许的路径下。
    if (!/^\/api(?:\/|$)|^\/oauth\/token\/?$/.test(incoming.pathname)) {
      return c.notFound();
    }
    const target = new URL(config.apiOrigin);
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    return forward(c, target, config.upstreamTimeoutMs, { raw: c.req.raw });
  };
  routes.all('/api/*', handle);
  routes.all('/oauth/token', handle);
  return routes;
}

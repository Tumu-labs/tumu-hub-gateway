import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../../config.ts';
import { forward } from '../../http/proxy.ts';
import type { AppService } from '../apps/service.ts';
import { watchBusinessErrors } from './alerts.ts';

export function apiProxyRoutes(apps: Pick<AppService, 'alertTarget'>, config: Config) {
  const routes = new Hono();
  const mount = (prefix: string, origin?: string, exact = false) => {
    routes.all(exact ? prefix : `${prefix}/*`, async (c: Context) => {
      const { pathname, search } = new URL(c.req.url);
      // Hono 路由匹配会解码部分字符，转发前用原始 URL 再确认一次边界。
      if (
        pathname !== prefix &&
        (exact ? pathname !== `${prefix}/` : !pathname.startsWith(`${prefix}/`))
      ) {
        return c.notFound();
      }
      if (!origin) throw new HTTPException(503, { message: 'Proxy is disabled' });
      const target = new URL(origin);
      target.pathname = pathname;
      target.search = search;
      const response = await forward(c, target, config.upstreamTimeoutMs, { raw: c.req.raw });
      if (prefix === '/api' && config.alertOrigins.length) {
        return watchBusinessErrors(c, response, apps, config);
      }
      return response;
    });
  };
  mount('/api', config.apiOrigin);
  mount('/oauth/token', config.apiOrigin, true);
  mount('/ai-chatbot', config.chatbotOrigin);
  mount('/ai-infra-api', config.aiInfraOrigin);
  mount('/socket.io', config.socketOrigin);
  mount('/exchange/sso/token', config.ssoOrigin, true);
  return routes;
}

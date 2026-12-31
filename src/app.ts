import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { requestId } from 'hono/request-id';
import type { Config } from './config.ts';
import { failure, handleError } from './http/responses.ts';
import { apiProxyRoutes } from './modules/api-proxy/routes.ts';
import type { AppRepository } from './modules/apps/model.ts';
import { managementRoutes } from './modules/apps/routes.ts';
import { createAppService } from './modules/apps/service.ts';
import { healthRoutes } from './modules/health/routes.ts';
import { hostingRoutes } from './modules/hosting/routes.ts';

export function createApp(repository: AppRepository, config: Config) {
  const app = new Hono({ strict: false });
  const apps = createAppService(repository);
  app.use(requestId({ headerName: 'X-Trace-ID' }));
  app.notFound((c) => c.json(failure(404), 404));
  app.onError(handleError);

  app.route('/health', healthRoutes(apps.count));
  app.route('/gw-api', managementRoutes(apps, config));
  if (config.corsOrigins.length) {
    app.use(
      cors({
        origin: config.corsOrigins.includes('*') ? '*' : config.corsOrigins,
        exposeHeaders: ['X-Trace-ID'],
      }),
    );
    app.use(async (c, next) => {
      await next();
      // 指定网关跨域策略时，不继承上游更宽的授权。
      const origin = c.req.header('origin') ?? '';
      if (!config.corsOrigins.includes('*') && !config.corsOrigins.includes(origin)) {
        c.res.headers.delete('Access-Control-Allow-Origin');
      }
      c.res.headers.delete('Access-Control-Allow-Credentials');
    });
  }
  app.route('/', apiProxyRoutes(apps, config));
  // 未启用的服务端接口不能由根路径 SPA 返回伪成功。
  app.all('/report-api/*', (c) => c.notFound());
  app.all('/metrics', (c) => c.notFound());
  // 页面托管包含通配路由，始终最后注册。
  app.route('/', hostingRoutes(apps.resolve, config));
  return app;
}

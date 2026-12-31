import { Hono } from 'hono';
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
  app.route('/', apiProxyRoutes(config));
  // 页面托管包含 GET 通配路由，始终最后注册。
  app.route('/', hostingRoutes(apps.resolve, config));
  return app;
}

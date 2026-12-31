import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../../config.ts';
import { readJson } from '../../http/json.ts';
import { success } from '../../http/responses.ts';
import { publication, rollback } from './releases.ts';
import { appId, appSchemas, route } from './schema.ts';
import type { AppService } from './service.ts';

export function managementRoutes(
  apps: AppService,
  config: Pick<Config, 'adminToken' | 'assetOrigins' | 'proxyOrigins' | 'apAppId'>,
) {
  const api = new Hono();
  if (!config.adminToken) {
    return api.all('*', () => {
      throw new HTTPException(503, { message: 'Management API is disabled' });
    });
  }

  const schemas = appSchemas(config.assetOrigins, config.proxyOrigins);
  api.use(
    async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    },
    bearerAuth({ token: config.adminToken }),
    bodyLimit({ maxSize: 64 * 1024 }),
  );

  api.get('/apps', async (c) => c.json(success(await apps.list())));
  api.get('/apps/list', async (c) => c.json(success(await apps.byId())));
  api.get('/platform', async (c) => c.json(success(await apps.byDomain())));
  api.get('/apps/domain/:domain', async (c) => {
    const binding = route.parse(c.req.param('domain'));
    return c.json(success(await apps.findByDomain(binding)));
  });
  api.on('GET', ['/apps/:appId', '/app/:appId'], async (c) => {
    const id = appId.parse(c.req.param('appId'));
    return c.json(success(await apps.find(id)));
  });
  api.post('/apps/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    await apps.create(id, await readJson(c, schemas.create));
    return c.json(success('success'));
  });
  api.patch('/apps/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    // 旧管理端单独 PATCH version 时也执行历史校验，不允许绕过发布流程。
    const change = await readJson(c, schemas.update.or(rollback));
    if ('version' in change) await apps.rollback(id, change.version);
    else await apps.update(id, change);
    return c.json(success('success'));
  });
  api.delete('/apps/:appId', async (c) => {
    await apps.remove(appId.parse(c.req.param('appId')));
    return c.json(success('success'));
  });
  api.post('/apps/publish/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    await apps.publish(id, await readJson(c, publication));
    return c.json(success('success'));
  });
  api.get('/apps/publishList/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    return c.json(success(await apps.history(id)));
  });

  // 旧 AP 地址可使用部署配置指定目标，保留统一的管理鉴权。
  const target = (id?: string) => {
    if (!id && !config.apAppId) {
      throw new HTTPException(400, { message: 'Specify appId or configure AP_APP_ID' });
    }
    return appId.parse(id ?? config.apAppId);
  };
  api.on('GET', ['/apps/version/:appId', '/ap/version'], async (c) => {
    const id = target(c.req.param('appId') ?? c.req.query('appId'));
    return c.json(success(await apps.versions(id)));
  });
  api.on('POST', ['/apps/rollback/:appId', '/ap/rollback'], async (c) => {
    const id = target(c.req.param('appId') ?? c.req.query('appId'));
    const { version } = await readJson(c, rollback);
    await apps.rollback(id, version);
    return c.json(success({ success: true, message: `已回滚到版本 ${version}`, version }));
  });
  api.all('*', (c) => c.notFound());
  return api;
}

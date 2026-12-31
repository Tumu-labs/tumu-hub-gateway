import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../../config.ts';
import { readJson } from '../../http/json.ts';
import { success } from '../../http/responses.ts';
import { appId, appSchemas, publication, route } from './schema.ts';
import type { AppService } from './service.ts';

export function managementRoutes(
  apps: AppService,
  config: Pick<Config, 'adminToken' | 'assetOrigins'>,
) {
  const api = new Hono();
  if (!config.adminToken) {
    return api.all('*', () => {
      throw new HTTPException(503, { message: 'Management API is disabled' });
    });
  }

  const schemas = appSchemas(config.assetOrigins);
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
    await apps.update(id, await readJson(c, schemas.update));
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
  api.all('*', (c) => c.notFound());
  return api;
}

import { Hono, type Context } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { Config } from '../config.ts';
import type { AppRepository } from './repository.ts';
import { appId, appSchemas, publication, route } from './schema.ts';

async function readJson(c: Context): Promise<unknown> {
  if (!/^application\/json(\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
    throw new HTTPException(415, { message: 'Expected application/json' });
  }
  try {
    return await c.req.json();
  } catch {
    throw new HTTPException(400, { message: 'Invalid JSON' });
  }
}

function success<T>(data: T) {
  return { code: 200, success: true, data, message: 'Success' };
}

function found<T>(value: T | undefined): T {
  if (value === undefined || value === false) {
    throw new HTTPException(404, { message: 'App not found' });
  }
  return value;
}

export function managementRoutes(apps: AppRepository, config: Config) {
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
  api.get('/apps/list', async (c) => {
    const entries = (await apps.list()).map((app) => [app.appId, app]);
    return c.json(success(Object.fromEntries(entries)));
  });
  api.get('/platform', async (c) => {
    const entries = (await apps.list()).flatMap((app) =>
      app.domain.split(',').map((key) => [key, app]),
    );
    return c.json(success(Object.fromEntries(entries)));
  });
  api.get('/apps/domain/:domain', async (c) => {
    const binding = route.parse(c.req.param('domain'));
    return c.json(success(found(await apps.findByDomain(binding))));
  });
  api.on('GET', ['/apps/:appId', '/app/:appId'], async (c) => {
    const id = appId.parse(c.req.param('appId'));
    return c.json(success(found(await apps.find(id))));
  });
  api.post('/apps/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    const input = schemas.create.parse(await readJson(c));
    if (input.appId && input.appId !== id) {
      throw new HTTPException(400, { message: 'appId must match the URL' });
    }
    await apps.create(id, input);
    return c.json(success('success'));
  });
  api.patch('/apps/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    found(await apps.update(id, schemas.update.parse(await readJson(c))));
    return c.json(success('success'));
  });
  api.delete('/apps/:appId', async (c) => {
    found(await apps.remove(appId.parse(c.req.param('appId'))));
    return c.json(success('success'));
  });
  api.post('/apps/publish/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    found(await apps.publish(id, publication.parse(await readJson(c))));
    return c.json(success('success'));
  });
  api.get('/apps/publishList/:appId', async (c) => {
    const id = appId.parse(c.req.param('appId'));
    return c.json(success(found(await apps.history(id))));
  });
  api.all('*', (c) => c.notFound());
  return api;
}

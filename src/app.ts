import { STATUS_CODES } from 'node:http';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requestId } from 'hono/request-id';
import { DatabaseError, type Pool } from 'pg';
import { ZodError } from 'zod';
import { appRepository } from './apps/repository.ts';
import { managementRoutes } from './apps/routes.ts';
import type { Config } from './config.ts';
import { gatewayRoutes } from './gateway.ts';

function failure(code: number, message = STATUS_CODES[code]) {
  return { code, success: false, data: null, message };
}

export function createApp(pool: Pool, config: Config) {
  const app = new Hono({ strict: false });
  const apps = appRepository(pool);
  app.use(requestId({ headerName: 'X-Trace-ID' }));
  app.notFound((c) => c.json(failure(404), 404));
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      const challenge = error.res?.headers.get('WWW-Authenticate');
      if (challenge) c.header('WWW-Authenticate', challenge);
      return c.json(failure(error.status, error.message || undefined), error.status);
    }
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      const field = issue?.path.join('.') || 'request';
      return c.json(failure(400, `Invalid ${field}: ${issue?.message}`), 400);
    }
    if (error instanceof DatabaseError && error.code === '23505') {
      return c.json(failure(409, 'App ID or domain path already exists'), 409);
    }
    console.error('Request failed', {
      traceId: c.get('requestId'),
      error: error.name,
      code: 'code' in error ? error.code : undefined,
    });
    return c.json(failure(500), 500);
  });

  app.get('/health', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const configCount = await apps.count();
      return c.json({ status: 'healthy', initialized: true, configCount });
    } catch {
      return c.json(
        { status: 'unhealthy', initialized: false, reason: 'database_unavailable' },
        503,
      );
    }
  });
  app.route('/gw-api', managementRoutes(apps, config));
  app.route('/', gatewayRoutes(apps, config));
  return app;
}

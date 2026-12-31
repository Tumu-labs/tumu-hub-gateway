import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import type { Config } from '../../src/config.ts';
import type { AppRepository } from '../../src/modules/apps/model.ts';
import { registerRoutes } from '../../src/routes.ts';

export const token = 'local-gateway-test-only-token';

export function createApp(repository: AppRepository, config: Config) {
  return registerRoutes(new Hono({ strict: false }), repository, config);
}

export async function listen(
  t: TestContext,
  handler: RequestListener,
  setup?: (server: Server) => void,
) {
  const server = createServer(handler);
  setup?.(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return `http://127.0.0.1:${address.port}`;
}

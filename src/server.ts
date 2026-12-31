import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { databaseUrl, loadConfig } from './config.ts';
import { createPool } from './db/pool.ts';
import { createAppRepository } from './modules/apps/repository.ts';

const config = loadConfig();
const pool = createPool(databaseUrl());
const app = createApp(createAppRepository(pool), config);

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`tumu-hub-gateway listening on port ${port}`);
  if (!config.adminToken) console.warn('ADMIN_TOKEN is unset; /gw-api is disabled');
});

function shutdown() {
  if (!server.listening) return;
  server.close(async () => {
    await pool.end();
  });
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

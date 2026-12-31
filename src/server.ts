import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { db } from './db.ts';
import { closeDatabase } from './db/client.ts';
import { attachSocketProxy } from './modules/api-proxy/socket.ts';
import { createAppRepository } from './modules/apps/repository.ts';

const config = loadConfig();
const app = createApp(createAppRepository(db), config);

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`tumu-hub-gateway listening on port ${port}`);
  if (!config.adminToken) console.warn('ADMIN_TOKEN is unset; /gw-api is disabled');
});
const closeSockets = attachSocketProxy(server, config);

function shutdown() {
  if (!server.listening) return;
  closeSockets();
  server.close(async () => {
    await closeDatabase(db);
  });
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

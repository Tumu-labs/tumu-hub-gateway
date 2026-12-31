import server, { closeSockets, config } from './app.ts';
import { db } from './db.ts';
import { closeDatabase } from './db/client.ts';

server.listen(config.port, () => {
  console.log(`tumu-hub-gateway listening on port ${config.port}`);
  if (!config.adminToken) console.warn('ADMIN_TOKEN is unset; /gw-api is disabled');
});

function shutdown() {
  if (!server.listening) return;
  closeSockets();
  server.close(async () => {
    await closeDatabase(db);
  });
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server } from 'node:http';
import test from 'node:test';
import { closeDatabase } from '../../src/db/client.ts';
import { token } from '../helpers/http.ts';

test('the Vercel entry exports an HTTP server without binding a port', async (t) => {
  // 此用例在独立测试进程中运行，只验证端口、升级处理和鉴权，不连接真实数据库。
  process.env.DATABASE_URL = 'postgresql://127.0.0.1:1/unused';
  process.env.ADMIN_TOKEN = token;
  const { default: server, closeSockets } = await import('../../src/app.ts');
  const { db } = await import('../../src/db.ts');
  t.after(async () => {
    closeSockets();
    await server[Symbol.asyncDispose]();
    await closeDatabase(db);
  });
  assert.ok(server instanceof Server);
  assert.equal(server.listening, false);
  assert.equal(server.listenerCount('upgrade'), 1);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch(`http://127.0.0.1:${address.port}/gw-api/apps`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).success, false);
});

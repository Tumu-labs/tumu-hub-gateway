import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { attachSocketProxy } from '../../src/modules/api-proxy/socket.ts';
import { listen } from '../helpers/http.ts';
import { stubRepository } from '../helpers/repository.ts';

test('internal routes and configured SSO upstream preserve method, data, paths and repeated query keys', async (t) => {
  const chatbot = await listen(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`chat: ${req.url}`);
  });
  const infra = await listen(t, async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    res.writeHead(201, { 'content-type': 'application/json', 'x-task-id': 'abc' });
    res.end(
      JSON.stringify({
        path: req.url,
        method: req.method,
        data: Buffer.concat(data).toString('hex'),
        cookie: req.headers.cookie,
        domain: req.headers.domain,
        trace: req.headers['x-trace-id'],
      }),
    );
  });
  const app = createApp(
    stubRepository(),
    loadConfig({
      CHATBOT_ORIGIN: chatbot,
      AI_INFRA_ORIGIN: infra,
      SSO_ORIGIN: chatbot,
    }),
  );
  for (const path of [
    '/ai-chatbot',
    '/ai-chatbot/a?x=0',
    '/socket.io/?EIO=4&transport=polling',
    '/exchange/sso/token',
  ]) {
    assert.equal(await (await app.request(path)).text(), `chat: ${path}`);
  }
  const path = '/ai-infra-api/upload?a=1&a=2';
  const response = await app.request(path, {
    method: 'PATCH',
    headers: { domain: 'fake.test', cookie: 'client=sess', 'x-trace-id': 'trace' },
    body: new Uint8Array([1, 0, 255]),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-task-id'), 'abc');
  assert.deepEqual(await response.json(), {
    path,
    method: 'PATCH',
    data: '0100ff',
    cookie: 'client=sess',
    trace: 'trace',
  });
});

test(
  'an active event stream survives the header timeout and client cancellation reaches the origin',
  { timeout: 5000 },
  async (t) => {
    const closed = Promise.withResolvers<void>();
    const origin = await listen(t, (_req, res) => {
      res.on('close', () => closed.resolve());
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: start\n\n');
      const timer = setTimeout(() => res.write('data: later\n\n'), 260);
      res.once('close', () => clearTimeout(timer));
    });
    const app = createApp(
      stubRepository(),
      loadConfig({ CHATBOT_ORIGIN: origin, UPSTREAM_TIMEOUT_MS: '150' }),
    );
    const local = await listen(t, getRequestListener(app.fetch));
    const response = await fetch(`${local}/ai-chatbot/stream`);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value!).toString(), 'data: start\n\n');
    const second = await reader.read();
    assert.equal(Buffer.from(second.value!).toString(), 'data: later\n\n');
    await reader.cancel();
    await closed.promise;
  },
);

test('old API, SSO, report and metrics paths cannot return a root SPA on disabled services', async () => {
  const app = createApp(stubRepository(), loadConfig({}));
  for (const path of ['/ai-chatbot', '/ai-infra-api/files', '/socket.io/', '/exchange/sso/token']) {
    assert.equal((await app.request(path)).status, 503, path);
  }
  for (const path of ['/metrics', '/report-api', '/report-api/logs']) {
    const result = await app.request(path);
    assert.equal(result.status, 404, path);
    assert.equal((await result.json()).success, false);
  }
  for (const [path, container] of [
    ['/share/share', 'browser'],
    ['/client/appstore/detail', 'modal'],
  ]) {
    const res = await app.request(`${path}?id=a%26b&id=1&container=external`);
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get('location'),
      `/embed/application/detail?id=a%26b&id=1&container=${container}`,
    );
  }
});

test('CORS is opt-in for public routes and never bypasses management authentication', async (t) => {
  const origin = await listen(t, (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.end('ok');
  });
  const app = createApp(
    stubRepository(),
    loadConfig({ CORS_ORIGINS: 'https://portal.test', API_ORIGIN: origin }),
  );
  const headers = {
    origin: 'https://portal.test',
    'access-control-request-headers': 'version,content-type',
  };
  const preflight = await app.request('/api/users', { headers, method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), headers.origin);
  assert.match(preflight.headers.get('access-control-allow-headers')!, /version/);
  const response = await app.request('/api/users', { headers });
  assert.equal(response.headers.get('access-control-allow-origin'), headers.origin);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.match(response.headers.get('vary')!, /Origin/);
  assert.equal(await response.text(), 'ok');
  const outside = await app.request('/api/users', { headers: { origin: 'https://outside.test' } });
  assert.equal(outside.headers.get('access-control-allow-origin'), null);
  const management = await app.request('/gw-api/apps', { headers, method: 'OPTIONS' });
  assert.equal(management.status, 503);
  assert.equal(management.headers.get('access-control-allow-origin'), null);
});

test(
  'JSON business errors trigger only approved hooks without copying credentials or bodies',
  { timeout: 5000 },
  async (t) => {
    const alert = Promise.withResolvers<string>();
    let lookups = 0;
    const reports: string[] = [];
    const origin = await listen(t, async (req, res) => {
      if (req.url === '/hook') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        reports.push(Buffer.concat(chunks).toString());
        res.end('ok');
        alert.resolve(reports[0]!);
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/large') return res.end('x'.repeat(65_537));
      if (req.url === '/api/ok') return res.end('{"success":true}');
      if (req.url === '/api/invalid') return res.end('not-json');
      res.end('{"success":false,"code":4001,"msg":"private-detail"}');
    });
    const repo = stubRepository({
      async alertTarget(host, path) {
        lookups++;
        return {
          name: host,
          hook: path === '/api/blocked' ? 'https://blocked.test/hook' : `${origin}/hook`,
        };
      },
    });
    const app = createApp(repo, loadConfig({ API_ORIGIN: origin, API_ALERT_ORIGINS: origin }));
    for (const path of ['/api/ok', '/api/invalid', '/api/large', '/oauth/token']) {
      await (await app.request(path)).text();
    }
    assert.equal(lookups, 0);
    const headers = {
      authorization: 'Bearer private-auth',
      cookie: 'private-cookie',
      'x-trace-id': 'test-123',
    };
    const res = await app.request('http://site.test/api/fail?key=private', { headers });
    assert.deepEqual(await res.json(), { success: false, code: 4001, msg: 'private-detail' });
    const sent = await alert.promise;
    assert.match(sent, /site\.test.*4001.*GET \/api\/fail.*test-123/);
    assert.doesNotMatch(sent, /private/);
    await (await app.request('/api/blocked')).text();
    assert.equal(lookups, 2);
    assert.equal(reports.length, 1);
  },
);

test(
  'Socket.IO upgrades use the configured upstream and reject unrelated paths',
  { timeout: 5000 },
  async (t) => {
    let upgraded = '';
    const origin = await listen(
      t,
      (_req, res) => res.end(),
      (server) => {
        server.on('upgrade', (req, socket) => {
          upgraded = `${req.headers.host}${req.url}`;
          const accept = createHash('sha1')
            .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          socket.once('data', () => socket.write(Buffer.from([0x81, 2, 0x6f, 0x6b])));
          socket.on('end', () => socket.end());
        });
      },
    );
    const config = loadConfig({ SOCKET_IO_ORIGIN: origin });
    const app = createApp(stubRepository(), config);
    let close = () => {};
    const local = await listen(t, getRequestListener(app.fetch), (server) => {
      close = attachSocketProxy(server, config);
    });
    const path = '/socket.io/?EIO=4&transport=websocket';
    const ws = new WebSocket(local.replace('http:', 'ws:') + path);
    try {
      const signal = AbortSignal.timeout(2500);
      await once(ws, 'open', { signal });
      const event = once(ws, 'message', { signal });
      ws.send('ping');
      const [message] = await event;
      assert.equal(message.data, 'ok');
      assert.equal(upgraded, `${new URL(origin).host}${path}`);
      const other = request(`${local}/other`, {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
      });
      const response = once(other, 'response', { signal });
      other.end();
      assert.equal((await response)[0].statusCode, 404);
    } finally {
      close();
    }
  },
);

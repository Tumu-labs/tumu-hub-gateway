import assert from 'node:assert/strict';
import test from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { listen, token } from '../helpers/http.ts';
import { stubRepository } from '../helpers/repository.ts';

function gateway(env: NodeJS.ProcessEnv = {}) {
  return createApp(stubRepository(), loadConfig(env));
}

test('management and proxy routes fail closed when unset', async () => {
  const app = gateway();
  for (const path of ['/gw-api', '/gw-api/apps', '/api', '/api/users', '/oauth/token']) {
    const res = await app.request(path);
    assert.equal(res.status, 503, path);
    assert.ok(res.headers.get('x-trace-id'));
  }
});

test('bearer auth precedes management handlers and validation', async () => {
  const app = gateway({ ADMIN_TOKEN: token });
  for (const value of ['', 'Bearer wrong']) {
    const res = await app.request('/gw-api/apps', { headers: { Authorization: value } });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate')!, /^Bearer/);
    assert.equal((await res.json()).success, false);
  }
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = (body: string, contentType = 'application/json') =>
    app.request('/gw-api/apps/demo', {
      method: 'POST',
      headers: { ...headers, 'content-type': contentType },
      body,
    });
  assert.equal((await post('{}', 'text/plain')).status, 415);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('{}')).status, 400);
  assert.equal((await post('{"name":"D","appId":"other","domain":"test"}')).status, 400);
  assert.equal((await post('x'.repeat(65_537))).status, 413);
  assert.equal((await app.request('/gw-api/unknown', { headers })).status, 404);
});

test('API proxy forwards the raw request, filters routing headers and preserves upstream responses', async (t) => {
  const origin = await listen(t, async (req, res) => {
    if (req.url === '/oauth/token') {
      res.writeHead(307, { location: '/api/redirected' }).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.writeHead(422, { 'content-type': 'application/json', 'set-cookie': ['one=1', 'two=2'] });
    res.end(
      JSON.stringify({
        method: req.method,
        url: req.url,
        headers: req.headers,
        bytes: Array.from(Buffer.concat(chunks)),
      }),
    );
  });
  const app = gateway({ API_ORIGIN: origin });
  const local = await listen(t, getRequestListener(app.fetch));
  const path = '/api/items?q=1&q=2&encoded=x%2Fy';
  const res = await fetch(local + path, {
    method: 'POST',
    headers: {
      cookie: 'session=test',
      authorization: 'Bearer client',
      'x-trace-id': 'test-trace',
      'x-forwarded-for': 'untrusted',
      'x-forwarded-host': 'untrusted',
      'x-real-ip': 'untrusted',
      forwarded: 'host=untrusted',
    },
    body: new Uint8Array([0, 128, 255]),
  });
  assert.equal(res.status, 422);
  assert.equal(res.headers.get('x-trace-id'), 'test-trace');
  assert.deepEqual(res.headers.getSetCookie(), ['one=1', 'two=2']);
  const data = await res.json();
  assert.equal(data.method, 'POST');
  assert.equal(data.url, path);
  assert.deepEqual(data.bytes, [0, 128, 255]);
  assert.equal(data.headers.host, new URL(origin).host);
  assert.equal(data.headers['x-forwarded-for'], undefined);
  assert.equal(data.headers['x-forwarded-host'], undefined);
  assert.equal(data.headers['x-real-ip'], undefined);
  assert.equal(data.headers.forwarded, undefined);
  assert.equal(data.headers.cookie, 'session=test');
  assert.equal(data.headers.authorization, 'Bearer client');
  assert.equal(data.headers['x-trace-id'], 'test-trace');
  const hop = await app.request('/api/items', {
    headers: { connection: 'x-hop', 'x-hop': 'local' },
  });
  assert.equal((await hop.json()).headers['x-hop'], undefined);
  const redirect = await fetch(`${local}/oauth/token`, { redirect: 'manual' });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get('location'), '/api/redirected');
  assert.equal((await fetch(`${local}/%61pi/other`)).status, 404);
});

test('API connection failures and timeouts map to 502 and 504', async (t) => {
  const offline = gateway({ API_ORIGIN: 'http://127.0.0.1:1' });
  assert.equal((await offline.request('/api')).status, 502);
  const origin = await listen(t, () => {});
  const slow = gateway({ API_ORIGIN: origin, UPSTREAM_TIMEOUT_MS: '50' });
  assert.equal((await slow.request('/api/wait')).status, 504);
});

test('static hosting preserves HEAD, conditional requests and byte ranges', async (t) => {
  const url = await listen(t, (req, res) => {
    res.setHeader('x-origin-method', req.method!);
    res.setHeader('etag', '"v1"');
    if (req.headers['if-none-match'] === '"v1"') return res.writeHead(304).end();
    if (req.headers.range === 'bytes=1-2' && req.headers['if-range'] === '"v1"') {
      return res.writeHead(206, { 'content-range': 'bytes 1-2/4' }).end('bc');
    }
    res.writeHead(200, { 'content-length': '4' }).end('abcd');
  });
  const repository = stubRepository({
    async resolve() {
      return { appId: 'demo', name: 'Demo', version: 'v1', prefix: '', type: 'spa', url };
    },
  });
  const app = createApp(repository, loadConfig({ ASSET_ORIGINS: url }));
  const head = await app.request('/main.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('x-origin-method'), 'HEAD');
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal(head.body, null);
  const cached = await app.request('/main.js', { headers: { 'if-none-match': '"v1"' } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get('etag'), '"v1"');
  const partial = await app.request('/main.js', {
    headers: { range: 'bytes=1-2', 'if-range': '"v1"' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 1-2/4');
  assert.equal(await partial.text(), 'bc');
  assert.equal((await app.request('/main.js', { method: 'POST' })).status, 404);
});

test('reserved endpoints bypass the hosting fallback and keep secrets out of errors', async () => {
  const repository = stubRepository({
    async count() {
      throw new Error('private database detail');
    },
    async resolve() {
      return { appId: 'root', name: 'Root', version: 'v1', prefix: '', type: 'spa', url: null };
    },
  });
  const app = createApp(repository, loadConfig({ ADMIN_TOKEN: token }));
  const health = await app.request('/health/');
  assert.equal(health.status, 503);
  assert.doesNotMatch(await health.text(), /private database detail/);
  const info = await app.request('/app-api/info');
  assert.deepEqual(await info.json(), { id: 'root', name: 'Root', version: 'v1' });
  assert.equal((await app.request('/app-api/unknown')).status, 404);
  assert.equal((await app.request('/gw-api/apps')).status, 401);
  assert.equal((await app.request('/ordinary/page')).status, 503);
});

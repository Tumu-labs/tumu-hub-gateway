import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { Pool } from 'pg';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { listen, token } from './helpers.ts';

function gateway(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  // These routes must work without touching PostgreSQL.
  const pool = new Pool({ host: '127.0.0.1', port: 1 });
  t.after(() => pool.end());
  return createApp(pool, loadConfig(env));
}

test('management and proxy routes fail closed when unset', async (t) => {
  const app = gateway(t);
  for (const path of ['/gw-api', '/gw-api/apps', '/api', '/api/users', '/oauth/token']) {
    const res = await app.request(path);
    assert.equal(res.status, 503, path);
    assert.ok(res.headers.get('x-trace-id'));
  }
});

test('bearer auth precedes management handlers and validation', async (t) => {
  const app = gateway(t, { ADMIN_TOKEN: token });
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
        bytes: [...Buffer.concat(chunks)],
      }),
    );
  });
  const app = gateway(t, { API_ORIGIN: origin });
  const local = await listen(t, getRequestListener(app.fetch));
  const path = '/api/items?q=1&q=2&encoded=x%2Fy';
  const res = await fetch(local + path, {
    method: 'POST',
    headers: {
      cookie: 'session=test',
      authorization: 'Bearer client',
      'x-trace-id': 'test-trace',
      'x-forwarded-for': 'untrusted',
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
  assert.equal(data.headers.forwarded, undefined);
  assert.equal(data.headers.cookie, 'session=test');
  assert.equal(data.headers.authorization, 'Bearer client');
  assert.equal(data.headers['x-trace-id'], 'test-trace');
  const redirect = await fetch(`${local}/oauth/token`, { redirect: 'manual' });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get('location'), '/api/redirected');
  assert.equal((await fetch(`${local}/%61pi/other`)).status, 404);
});

test('API connection failures and timeouts map to 502 and 504', async (t) => {
  const offline = gateway(t, { API_ORIGIN: 'http://127.0.0.1:1' });
  assert.equal((await offline.request('/api')).status, 502);
  const origin = await listen(t, () => {});
  const slow = gateway(t, { API_ORIGIN: origin, UPSTREAM_TIMEOUT_MS: '50' });
  assert.equal((await slow.request('/api/wait')).status, 504);
});

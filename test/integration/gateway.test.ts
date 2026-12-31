import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createAppRepository } from '../../src/modules/apps/repository.ts';
import { database } from '../helpers/database.ts';
import { listen, token } from '../helpers/http.ts';

function client({ db, schema }: Awaited<ReturnType<typeof database>>, origins = '') {
  const config = loadConfig({ ADMIN_TOKEN: token, ASSET_ORIGINS: origins });
  const app = createApp(createAppRepository(db, schema), config);
  const manage = async (path: string, method = 'GET', input?: unknown, expected = 200) => {
    const response = await app.request(`/gw-api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`);
    assert.equal(result.code, expected);
    assert.equal(result.success, expected === 200);
    return result.data;
  };
  const info = async (path = '/', host = 'hub.test') => {
    const response = await app.request(`http://${host}/app-api/info`, {
      headers: { 'base-url': path },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { app, manage, info };
}

test('migration is serialized and repeatable, health checks the initialized schema', async (t) => {
  const db = await database(t);
  const { app } = client(db);
  const before = await app.request('/health');
  assert.equal(before.status, 503);
  assert.equal((await before.json()).reason, 'database_unavailable');
  const results = await Promise.all([migrate(db.pool), migrate(db.pool)]);
  assert.deepEqual(results.flat(), ['001_gateway.sql']);
  assert.deepEqual(await migrate(db.pool), []);
  const after = await app.request('/health');
  assert.equal(after.status, 200);
  assert.deepEqual(await after.json(), { status: 'healthy', initialized: true, configCount: 0 });
});

test('CRUD, route conflicts, rollback and longest path matching across gateway instances', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const { manage } = client(db);
  const { app, info } = client(db);
  const main = {
    name: 'Hub',
    domain: 'Hub.TEST, https://alias.test/',
    version: '1.0',
    env: { key: 'private' },
  };
  await manage('/apps/hub', 'POST', main);
  await manage('/apps/docs', 'POST', { name: 'Docs', domain: 'hub.test/docs' });
  await manage('/apps/deep', 'POST', { name: 'Deep', domain: 'hub.test/docs/api' });
  assert.equal((await (await app.request('/health')).json()).configCount, 3);
  assert.deepEqual(await info('/docs-old'), { id: 'hub', name: 'Hub', version: '1.0' });
  assert.equal((await info('/docs/intro')).id, 'docs');
  assert.equal((await info('/docs/api/reference?lang=zh')).id, 'deep');
  assert.equal((await info('docs//api/reference')).id, 'deep');
  assert.equal((await info('/', 'alias.test')).id, 'hub');
  assert.deepEqual(await info('/', 'missing.test'), {});
  const hub = await manage('/apps/hub');
  assert.deepEqual(hub.env, { key: 'private' });
  assert.deepEqual(await manage('/app/hub'), hub);
  assert.equal((await manage('/apps')).length, 3);
  assert.deepEqual((await manage('/apps/list')).hub, hub);
  const platform = await manage('/platform');
  assert.deepEqual(platform['alias.test'], hub);
  assert.equal(platform['hub.test/docs'].appId, 'docs');
  assert.equal((await manage('/apps/domain/hub.test%2Fdocs%2Fapi')).appId, 'deep');

  await manage('/apps/hub', 'POST', { ...main, domain: 'other.test' }, 409);
  await manage('/apps/conflict', 'POST', { ...main, domain: 'other.test,hub.test/docs' }, 409);
  await manage('/apps/conflict', 'GET', undefined, 404);
  assert.deepEqual(await info('/', 'other.test'), {});
  await manage('/apps/docs', 'PATCH', { name: 'Conflicting', domain: 'alias.test' }, 409);
  assert.deepEqual(await info('/docs'), { id: 'docs', name: 'Docs', version: '' });
  await manage('/apps/docs', 'PATCH', { name: 'Guide', domain: 'hub.test/guide' });
  assert.equal((await info('/docs')).id, 'hub');
  assert.equal((await info('/guide/start')).name, 'Guide');
  await manage('/apps/docs', 'DELETE');
  assert.equal((await info('/guide')).id, 'hub');
  await manage('/apps/docs', 'DELETE', undefined, 404);
  await manage('/apps/docs', 'PATCH', { name: 'Gone' }, 404);
  await manage('/apps/docs', 'PATCH', { domain: 'alias.test' }, 404);
  assert.equal((await info('/', 'alias.test')).id, 'hub');
});

test('concurrent route changes keep names, aliases and private settings together', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const { manage, info } = client(db);
  await manage('/apps/site', 'POST', { name: 'Initial', domain: 'old.test,hub.test/site' });
  const changes = ['alpha', 'beta'].map((name) => ({
    name,
    domain: `${name}.test,hub.test/site`,
    env: { label: `站点 '${name}'` },
  }));
  await Promise.all(changes.map((input) => manage('/apps/site', 'PATCH', input)));
  const { name, domain, env } = await manage('/apps/site');
  assert.deepEqual(
    { name, domain, env },
    changes.find((change) => change.name === name),
  );
  assert.deepEqual(await info('/', 'old.test'), {});
  assert.equal((await info('/site/details')).name, name);
  assert.equal((await info('/', `${name}.test`)).id, 'site');
  assert.equal(Object.keys(await manage('/platform')).length, 2);
});

test('concurrent releases keep the active version in sync with the most recent 50 history entries', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const { manage, info } = client(db);
  await manage('/apps/publish/hub', 'POST', { version: 'v0' }, 404);
  await manage('/apps/hub', 'POST', { name: 'Hub', domain: 'hub.test' });
  assert.deepEqual(await manage('/apps/publishList/hub'), []);
  const releases = Array.from({ length: 52 }, (_, index) => ({
    version: `v${index}`,
    publisher: 'test',
    commit: `revision-${index}`,
    commitMsg: 'Release',
  }));
  await Promise.all(releases.map((release) => manage('/apps/publish/hub', 'POST', release)));
  const history = await manage('/apps/publishList/hub');
  assert.equal(history.length, 50);
  assert.equal((await info()).version, history[0].version);
  assert.equal(history[0].publisher, 'test');
  assert.ok(Date.parse(history[0].time));
  const count = async () =>
    (await db.pool.query('SELECT count(*)::int AS n FROM app_releases')).rows[0].n;
  assert.equal(await count(), releases.length);
  await manage('/apps/hub', 'DELETE');
  assert.equal(await count(), 0);
  await manage('/apps/publishList/hub', 'GET', undefined, 404);
});

test('hosting follows publications immediately and isolates static origins from user credentials', async (t) => {
  const origin = await listen(t, (req, res) => {
    if (req.url?.endsWith('/redirect.js')) {
      res.writeHead(302, { location: '/other.js' }).end();
      return;
    }
    res.setHeader('Set-Cookie', 'origin=invalid');
    res.setHeader('x-origin-path', req.url!);
    res.setHeader('x-origin-auth', req.headers.authorization ?? 'absent');
    res.setHeader('x-origin-cookie', req.headers.cookie ?? 'absent');
    res.setHeader('x-origin-trace', req.headers['x-trace-id']!);
    if (req.url?.endsWith('.png')) {
      res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([0, 16, 255]));
    } else {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<p>Example</p>');
    }
  });
  const db = await database(t);
  await migrate(db.pool);
  const { app, manage } = client(db, origin);
  const request = (path: string) =>
    app.request(`http://hub.test${path}`, {
      headers: { cookie: 'session=private', authorization: 'Bearer secret' },
    });
  await manage('/apps/docs', 'POST', {
    name: 'Docs',
    domain: 'hub.test/docs',
    url: `${origin}/dist`,
  });
  assert.equal((await request('/docs/page')).status, 503);
  await manage('/apps/publish/docs', 'POST', { version: 'v1' });
  const page = await request('/docs/page?secret=private');
  assert.equal(await page.text(), '<p>Example</p>');
  assert.equal(page.headers.get('x-origin-path'), '/dist/v1/index.html');
  assert.equal(page.headers.get('x-origin-auth'), 'absent');
  assert.equal(page.headers.get('x-origin-cookie'), 'absent');
  assert.equal(page.headers.get('x-origin-trace'), page.headers.get('x-trace-id'));
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('cache-control'), 'no-cache');

  await manage('/apps/publish/docs', 'POST', { version: 'v2' });
  const asset = await request('/docs/images/icon.png');
  assert.equal(asset.headers.get('x-origin-path'), '/dist/v2/images/icon.png');
  assert.equal(asset.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await asset.arrayBuffer())], [0, 16, 255]);
  await manage('/apps/docs', 'PATCH', { type: 'ssg' });
  const article = await request('/docs/article');
  assert.equal(article.headers.get('x-origin-path'), '/dist/v2/article/index.html');
  await article.body?.cancel();
  assert.equal((await request('/docs/redirect.js')).status, 502);
  assert.equal((await request('/docs-not-mounted')).status, 404);
  assert.equal((await request('/docs/%2Fsecret.js')).status, 400);
  assert.equal((await request('/docs/%00')).status, 400);
  await manage('/apps/docs', 'PATCH', { url: 'https://outside.test' }, 400);
  await manage('/apps/docs', 'PATCH', { url: null });
  assert.equal((await request('/docs')).status, 503);
});

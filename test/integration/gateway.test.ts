import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createAppRepository } from '../../src/modules/apps/repository.ts';
import { database } from '../helpers/database.ts';
import { listen, token } from '../helpers/http.ts';

function client(
  { db, schema }: Awaited<ReturnType<typeof database>>,
  origins = '',
  env: NodeJS.ProcessEnv = {},
) {
  const config = loadConfig({ ADMIN_TOKEN: token, ASSET_ORIGINS: origins, ...env });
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
  assert.deepEqual(results.flat(), ['001_gateway.sql', '002_hosting_and_releases.sql']);
  assert.deepEqual(await migrate(db.pool), []);
  const after = await app.request('/health');
  assert.equal(after.status, 200);
  assert.deepEqual(await after.json(), { status: 'healthy', initialized: true, configCount: 0 });
});

test('upgrade from 001 preserves existing records without exposing private env or changing asset layout', async (t) => {
  const db = await database(t);
  await db.pool.query(
    await readFile(new URL('../../migrations/001_gateway.sql', import.meta.url), 'utf8'),
  );
  await db.pool.query(`
    CREATE TABLE gateway_migrations (name text PRIMARY KEY);
    INSERT INTO gateway_migrations VALUES ('001_gateway.sql');
    INSERT INTO apps(app_id, name, version, env) VALUES ('old', 'Old', '10', '{"KEY":"private"}');
    INSERT INTO app_routes(host, prefix, app_id) VALUES ('hub.test', '/old', 'old');
    INSERT INTO app_releases(app_id, version, commit_hash, commit_msg, publisher)
    VALUES ('old', '10', 'old-commit', 'upgrade', 'Alice');
  `);
  const { app, manage } = client(db);
  assert.equal((await app.request('/health')).status, 503);
  assert.deepEqual(await migrate(db.pool), ['002_hosting_and_releases.sql']);
  const site = await manage('/apps/old');
  assert.equal(site.publishList[0].commit, 'old-commit');
  assert.equal(site.preservePrefix, false);
  assert.deepEqual(site.env, { KEY: 'private' });
  const resolved = await createAppRepository(db.db, db.schema).resolve('hub.test', '/old');
  assert.deepEqual(resolved?.publicEnv, {});
  assert.doesNotMatch(JSON.stringify(resolved), /private|old-commit/);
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
  const discarded = releases.find(
    (item) => !history.some((row: { version: string }) => row.version === item.version),
  );
  assert.ok(discarded);
  await manage('/apps/rollback/hub', 'POST', { version: discarded.version }, 400);
  assert.equal((await info()).version, history[0].version);
  await manage('/apps/rollback/hub', 'POST', { version: history[49].version });
  assert.equal((await info()).version, history[49].version);
  assert.deepEqual(await manage('/apps/publishList/hub'), history);
  assert.equal(await count(), releases.length);
  await manage('/apps/hub', 'DELETE');
  assert.equal(await count(), 0);
  await manage('/apps/publishList/hub', 'GET', undefined, 404);
});

test('legacy imports, history-only publications, AP listing and checked rollback share one release history', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const { app, manage } = client(db, '', { AP_APP_ID: 'console' });
  const second = client(db);
  const publishList = [
    {
      version: 20,
      id: 'release-20',
      time: '2025-01-02 03:04:05',
      order: { publisher: 'Alice' },
      runId: 123,
    },
    { version: '19', time: '2025-01-02 03:04:05', commitMsg: 'previous' },
  ];
  const input = {
    appId: 'console',
    domain: 'hub.test',
    name: 'Console',
    createType: 'exist',
    appType: 'react',
    publishList,
  };
  await manage('/apps/console', 'POST', input);
  const original = await manage('/apps/console');
  assert.equal(original.version, '20');
  assert.equal(original.preservePrefix, true);
  assert.equal(original.publishList[0].version, '20');
  assert.deepEqual(original.publishList[0].order, { publisher: 'Alice' });
  assert.equal(original.publishList[0].time, '2025-01-02 03:04:05');
  assert.equal(Date.parse(original.publishList[0].publishedAt), Date.parse('2025-01-01T19:04:05Z'));
  assert.equal(original.publishList[1].version, '19');
  await manage('/apps/publish/console', 'POST', {
    version: 21,
    publisher: 'Ben',
    commit: '123',
    commitMsg: '上线',
  });
  await manage('/apps/publish/console', 'POST', {
    publisher: 'Alice',
    commit: 'new',
    commitMsg: '记录构建',
  });
  const history = await manage('/apps/publishList/console');
  assert.equal(history.length, 4);
  assert.equal(history[0].version, null);
  assert.equal(history[0].commitMsg, '记录构建');
  assert.match(history[0].time, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.deepEqual((await manage('/apps/console')).publishList, history);
  assert.deepEqual((await manage('/apps/list')).console.publishList, history);
  assert.deepEqual(await manage('/ap/version'), [history[1], history[0], history[2], history[3]]);
  assert.equal((await app.request('/gw-api/ap/version')).status, 401);
  assert.equal((await app.request('/gw-api/ap/rollback', { method: 'POST' })).status, 401);
  await second.manage('/ap/version', 'GET', undefined, 400);
  await manage('/apps/publish/console', 'POST', {}, 400);
  await manage('/ap/rollback', 'POST', { version: 999 }, 400);
  await manage('/apps/console', 'PATCH', { version: 'not-released' }, 400);
  await manage('/apps/rollback/unknown', 'POST', { version: 20 }, 404);
  assert.equal((await second.info()).version, '21');
  await manage('/ap/rollback', 'POST', { version: 19 });
  assert.equal((await second.info()).version, '19');
  const versions = await second.manage('/ap/version?appId=console');
  assert.deepEqual(versions, [history[3], ...history.slice(0, 3)]);
  assert.deepEqual(await manage('/apps/version/console'), versions);
  await manage('/apps/console', 'PATCH', { version: '20' });
  assert.equal((await second.info()).version, '20');
  assert.deepEqual(await second.manage('/apps/publishList/console'), history);
  await manage('/apps/copy', 'POST', { ...input, appId: 'copy', domain: 'new.test,hub.test' }, 409);
  await manage('/apps/copy', 'GET', undefined, 404);
  const { rows } = await db.pool.query(
    "SELECT count(*)::int AS n FROM app_releases WHERE app_id = 'copy'",
  );
  assert.equal(rows[0].n, 0);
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

test('legacy SPA, SSG, static files and the page cache follow the selected version and public settings', async (t) => {
  const paths: string[] = [];
  const origin = await listen(t, (req, res) => {
    paths.push(req.url!);
    if (req.url?.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('const n=1');
      return;
    }
    res.writeHead(200, {
      ETag: '"source"',
      'Content-Type': 'text/html',
      'Cache-Control': 'max-age=600',
    });
    res.end(`<!doctype html><html><head><link rel="shortcut icon" href="/favicon.ico">
      <script>const before=true; window.YD = { old: true }; boot(window.YD);</script>
      </head><body>首页</body></html>`);
  });
  const db = await database(t);
  await migrate(db.pool);
  const { app } = client(db, origin, { TRUST_DOMAIN_HEADER: 'true' });
  const { manage } = client(db, origin);
  const child = {
    appId: 'shop',
    version: 5,
    url: `${origin}/micro`,
    baseroute: '/shop',
    iframe: true,
    config: { foo: 1 },
    locales: { en: { title: 'Shop' } },
    commit: 'hidden-commit',
  };
  await manage('/apps/portal', 'POST', {
    name: 'Portal',
    domain: 'hub.test/docs',
    appType: 'html',
    createType: 'create',
    url: `${origin}/site/`,
    version: 'v1',
    env: {
      flag: true,
      private: 'never-public',
      ERROR_WEB_HOOK: 'private-webhook',
      app: 'original',
    },
    publicEnvKeys: ['flag', 'app'],
    publicEnv: { app: '公开', items: [1, false, null] },
    locales: { zh: { title: '首页' } },
    microApps: [child],
  });
  await manage('/apps/portal', 'PATCH', { publicEnvKeys: ['ERROR_WEB_HOOK'] }, 400);
  await manage('/apps/portal', 'PATCH', { publicEnv: { ADMIN_TOKEN: 'never-public' } }, 400);
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    app.request(`http://ingress.test${path}`, {
      headers: { domain: 'hub.test', ...headers },
      method,
    });
  const result = await get('/docs/home?token=private', { 'x-trace-id': 'first' });
  assert.equal(result.status, 200);
  const text = await result.text();
  assert.doesNotMatch(text, /hidden-commit|never-public|private-webhook|old: true/);
  assert.ok(text.includes(`href="${origin}/site/v1/favicon.ico"`));
  assert.ok(text.includes('const before=true;'));
  assert.ok(text.includes('boot(window.YD);'));
  const payload = JSON.parse(text.match(/window\.YD = (\{.*\}); boot/)![1]!);
  assert.deepEqual(payload, {
    flag: true,
    app: '公开',
    version: 'v1',
    items: [1, false, null],
    zh: { title: '首页' },
    MICRO_APPS: [
      {
        name: 'shop',
        url: `${origin}/micro/5/index.html`,
        baseroute: '/shop',
        iframe: true,
        destroy: false,
        config: child.config,
        locales: child.locales,
      },
    ],
  });
  assert.equal(Number(result.headers.get('content-length')), Buffer.byteLength(text));
  assert.equal(result.headers.get('x-trace-id'), 'first');
  const tag = result.headers.get('etag')!;
  assert.notEqual(tag, '"source"');
  const hit = await get('/docs/another', { 'if-none-match': `W/${tag}`, 'x-trace-id': 'second' });
  assert.equal(hit.status, 304);
  assert.equal(hit.headers.get('x-trace-id'), 'second');
  assert.equal(hit.body, null);
  const head = await get('/docs', {}, 'HEAD');
  assert.equal(head.body, null);
  assert.equal(head.headers.get('content-length'), result.headers.get('content-length'));
  await manage('/apps/publish/portal', 'POST', { publisher: 'Only history' });
  assert.equal(await (await get('/docs')).text(), text);
  assert.deepEqual(paths, ['/site/v1/index.html']);
  const preview = await get('/docs/admin', { version: 'v0' });
  assert.match(await preview.text(), /"version":"v0"/);
  assert.deepEqual(
    await (await get('/app-api/info', { baseurl: '/docs/page', version: 'v0' })).json(),
    { name: 'Portal', id: 'portal', version: 'v0' },
  );
  const js = await get('/docs/main.js?t=2', { version: 'v0' });
  assert.match(js.headers.get('content-type')!, /javascript/);
  assert.equal(await js.text(), 'const n=1');
  assert.deepEqual(paths.slice(1), ['/site/v0/index.html', '/site/v0/docs/main.js']);
  await manage('/apps/portal', 'PATCH', { microApps: [{ ...child, version: 6 }] });
  const updated = await get('/docs', { 'if-none-match': tag });
  assert.equal(updated.status, 200);
  assert.ok((await updated.text()).includes('/micro/6/index.html'));
  await manage('/apps/publish/portal', 'POST', { version: 'v2' });
  assert.match(await (await get('/docs')).text(), /"version":"v2"/);
  await manage('/apps/publish/portal', 'POST', { version: 'v3' });
  assert.match(await (await get('/docs')).text(), /"version":"v3"/);
  await manage('/apps/rollback/portal', 'POST', { version: 'v2' });
  assert.match(await (await get('/docs')).text(), /"version":"v2"/);
  assert.deepEqual(paths.slice(-4), [
    '/site/v1/index.html',
    '/site/v2/index.html',
    '/site/v3/index.html',
    '/site/v2/index.html',
  ]);
  await manage('/apps/portal', 'PATCH', { type: 'ssg' });
  await (await get('/docs/intro/')).text();
  await (await get('/docs/index.html')).text();
  assert.deepEqual(paths.slice(-2), ['/site/v2/docs/intro/index.html', '/site/v2/docs/index.html']);
});

test('proxy targets are checked on save and again when routing; private hooks stay out of public queries', async (t) => {
  const origin = await listen(t, (req, res) => {
    res.writeHead(202, { 'Content-Type': 'application/json', 'Set-Cookie': 'auth=rotated' });
    res.end(JSON.stringify({ path: req.url, method: req.method, auth: req.headers.authorization }));
  });
  const db = await database(t);
  await migrate(db.pool);
  const { app, manage } = client(db, '', { PROXY_ORIGINS: origin });
  const proxy = { target: `${origin}/base`, changeOrigin: true };
  const env = { ERROR_WEB_HOOK: `${origin}/webhook` };
  await manage('/apps/work', 'POST', { name: 'Work', domain: 'hub.test/work', proxy, env });
  const repository = createAppRepository(db.db, db.schema);
  assert.deepEqual(await repository.alertTarget('hub.test', '/work/api'), {
    name: 'Work',
    hook: env.ERROR_WEB_HOOK,
  });
  assert.doesNotMatch(JSON.stringify(await repository.resolve('hub.test', '/work')), /webhook/);
  await manage('/apps/work', 'PATCH', { proxy: { target: 'https://unapproved.test' } }, 400);
  const res = await app.request('http://hub.test/work/task?id=2&id=3', {
    method: 'PUT',
    headers: { authorization: 'Bearer client' },
    body: 'x',
  });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), {
    method: 'PUT',
    path: '/base/work/task?id=2&id=3',
    auth: 'Bearer client',
  });
  assert.equal(res.headers.get('set-cookie'), 'auth=rotated');
  await manage('/apps/work', 'PATCH', { proxy: { ...proxy, stripPrefix: true } });
  assert.equal(
    (await (await app.request('http://hub.test/work/index.js')).json()).path,
    '/base/index.js',
  );
  assert.equal((await client(db).app.request('http://hub.test/work')).status, 503);
  const mixed = client(db, origin, { PROXY_ORIGINS: origin });
  await mixed.manage('/apps/work', 'PATCH', { url: `${origin}/static` });
  await mixed.manage('/apps/publish/work', 'POST', { version: 10 });
  const get = (path: string) =>
    mixed.app.request(`http://hub.test/work${path}`, {
      headers: { authorization: 'Bearer client' },
    });
  assert.equal((await (await get('/intro')).json()).path, '/base/intro');
  const file = await get('/main.js?user=private');
  assert.equal(file.headers.get('set-cookie'), null);
  assert.deepEqual(await file.json(), { path: '/static/10/main.js', method: 'GET' });
  await manage('/apps/work', 'PATCH', { proxy: null });
  assert.equal((await app.request('http://hub.test/work')).status, 503);
});

test('stored version selection policies can be replaced or removed without changing the published version', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const { app, manage } = client(db, '', {
    TRUST_REAL_IP_HEADER: 'true',
    INTERNAL_GRAY_IPS: '192.0.2.10',
  });
  await manage('/apps/site', 'POST', {
    name: 'Site',
    domain: 'hub.test',
    version: 1,
    canary: [{ enterpriseUuid: 'acme', version: 3, users: [{ uuid: 'user', version: 4 }] }],
    internalCanary: { enabled: true, version: 5 },
    percentCanary: { percentage: 100, version: 2 },
    backendGray: { enabled: true, featureKey: 'flag', version: 6 },
    swimlaneGray: { enabled: true },
  });
  const check = async (headers: Record<string, string>, version: string) => {
    const res = await app.request('http://hub.test/app-api/info', { headers });
    assert.deepEqual(await res.json(), { id: 'site', name: 'Site', version });
  };
  await check({ cookie: 'enterpriseUuid=acme; uuid=user' }, '4');
  await check({ cookie: 'enterpriseUuid=acme; uuid=other' }, '3');
  await check({ 'x-real-ip': '192.0.2.10' }, '5');
  await check({}, '2');
  await manage('/apps/site', 'PATCH', { canary: null, percentCanary: null, internalCanary: null });
  await check({ cookie: 'enterpriseUuid=acme; uuid=user', 'x-real-ip': '192.0.2.10' }, '1');
  const stored = await manage('/apps/site');
  assert.deepEqual(stored.backendGray, { enabled: true, featureKey: 'flag', version: '6' });
  assert.deepEqual(stored.swimlaneGray, { enabled: true });
  assert.deepEqual(stored.publishList, []);
});

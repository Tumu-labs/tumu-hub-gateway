import assert from 'node:assert/strict';
import test from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import type { MatchedApp } from '../../src/modules/apps/model.ts';
import { listen } from '../helpers/http.ts';
import { stubRepository } from '../helpers/repository.ts';

const defaultSite: MatchedApp = {
  appId: 'portal',
  name: 'Portal',
  prefix: '',
  type: 'spa',
  url: 'https://assets.test/site',
  version: 'main',
};

function serve(site: Partial<MatchedApp> = {}, env: NodeJS.ProcessEnv = {}) {
  const repository = stubRepository({ resolve: async () => ({ ...defaultSite, ...site }) });
  return createApp(repository, loadConfig({ ASSET_ORIGINS: 'https://assets.test', ...env }));
}

test('trusted domain, base URL and version headers select the same app for pages, info and files', async (t) => {
  const origin = await listen(t, (req, res) => res.end(req.url));
  const repository = stubRepository({
    async resolve(host, path) {
      if (host !== 'site.test' || !path.startsWith('/docs')) return;
      return { ...defaultSite, prefix: '/docs', url: origin };
    },
  });
  const request = {
    headers: { domain: 'SITE.test', version: 'preview.5', 'base-url': '/docs/sub?x' },
  };
  const strict = createApp(repository, loadConfig({ ASSET_ORIGINS: origin }));
  assert.deepEqual(await (await strict.request('/app-api/info', request)).json(), {});
  const preview = createApp(
    repository,
    loadConfig({ ASSET_ORIGINS: origin, TRUST_DOMAIN_HEADER: 'true' }),
  );
  const info = await preview.request('/app-api/info', request);
  assert.deepEqual(await info.json(), { name: 'Portal', id: 'portal', version: 'preview.5' });
  assert.equal(
    await (await preview.request('/docs/start', request)).text(),
    '/preview.5/index.html',
  );
  assert.equal(await (await preview.request('/docs/app.js', request)).text(), '/preview.5/app.js');
  for (const path of ['/app-api/info', '/docs/start', '/docs/app.js']) {
    const res = await preview.request(path, {
      headers: { ...request.headers, version: '../escape' },
    });
    assert.equal(res.status, 400);
  }
  const disabled = serve({}, { ALLOW_VERSION_HEADER: 'false' });
  assert.equal((await (await disabled.request('/app-api/info', request)).json()).version, 'main');
});

test('CDN rewrites HTML only; no-store, private, nonce and Set-Cookie responses stay out of the LRU', async (t) => {
  let calls = 0;
  const cdn = await listen(t, (req, res) => {
    calls++;
    const path = req.url!;
    if (path.includes('/nocache/')) res.setHeader('Cache-Control', 'no-cache');
    if (path.includes('/store/')) res.setHeader('Cache-Control', 'no-store');
    if (path.includes('/private/')) res.setHeader('Cache-Control', 'private');
    if (path.includes('/expire/')) res.setHeader('Cache-Control', 'max-age=0');
    if (path.includes('/shared/')) res.setHeader('Cache-Control', 'max-age=60, s-maxage=0');
    if (path.includes('/cookie/')) res.setHeader('Set-Cookie', 'upstream=never');
    if (path.includes('/nonce/'))
      res.setHeader('Content-Security-Policy', "script-src 'nonce-abc'");
    if (path.includes('/vary/')) res.setHeader('Vary', 'Accept-Language');
    res.end(`${path} - ${calls}`);
  });
  const asset = await listen(t, (req, res) => res.end(`asset: ${req.url}`));
  const site = { url: `${asset}/web`, type: 'ssg' as const };
  const env = { ASSET_ORIGINS: asset, CDN_ORIGIN: cdn };
  const app = serve(site, env);
  for (const path of [
    '/nocache',
    '/store',
    '/private',
    '/expire',
    '/shared',
    '/cookie',
    '/nonce',
    '/vary',
  ]) {
    const first = await app.request(path);
    assert.equal(first.headers.get('set-cookie'), null);
    if (path === '/store') assert.equal(first.headers.get('cache-control'), 'no-store');
    if (path === '/private') assert.equal(first.headers.get('cache-control'), 'private, no-cache');
    assert.notEqual(await first.text(), await (await app.request(path)).text(), path);
  }
  const first = await (await app.request('/intro')).text();
  assert.match(first, /^\/web\/main\/intro\/index\.html/);
  assert.equal(await (await app.request('/intro')).text(), first);
  assert.equal(await (await app.request('/img.svg')).text(), 'asset: /web/main/img.svg');
  const noCache = serve(site, { ...env, HTML_CACHE_TTL_MS: '0' });
  assert.notEqual(
    await (await noCache.request('/')).text(),
    await (await noCache.request('/')).text(),
  );
});

test('HTTP and body errors do not become successful cached pages', async (t) => {
  const origin = await listen(t, (req, res) => {
    if (req.url?.includes('/missing/')) return res.writeHead(404).end('missing');
    if (req.url?.includes('/redirect/'))
      return res.writeHead(302, { location: 'https://other.test' }).end();
    if (req.url?.includes('/oversize/')) return res.end(Buffer.alloc(4 * 1024 * 1024 + 1));
    if (req.url?.includes('/slow/')) return res.write('partial');
    res.end('<html><head></head></html>');
  });
  const site = { url: origin, type: 'ssg' as const, publicEnv: { enabled: true } };
  const app = serve(site, { ASSET_ORIGINS: origin });
  const missing = await app.request('/missing');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'missing');
  assert.equal((await app.request('/redirect')).status, 502);
  assert.equal((await app.request('/oversize')).status, 502);
  const short = serve(site, { ASSET_ORIGINS: origin, UPSTREAM_TIMEOUT_MS: '120' });
  assert.equal((await short.request('/slow')).status, 504);
  assert.match(
    await (await app.request('/')).text(),
    /<head><script>window\.YD = \{"enabled":true/,
  );
});

test('enterprise and user selection precedes IP and sticky percentage; file requests use the current version', async (t) => {
  const origin = await listen(t, (req, res) => res.end(req.url));
  const site: Partial<MatchedApp> = {
    url: origin,
    canary: [
      { enterpriseUuid: 'org', users: [{ uuid: 'alice', version: 'personal' }], version: 'org' },
    ],
    internalCanary: { enabled: true, version: 'internal' },
    percentCanary: { version: 'gray', percentage: 25 },
  };
  const env = {
    ASSET_ORIGINS: origin,
    INTERNAL_GRAY_IPS: '192.0.2.1',
    TRUST_REAL_IP_HEADER: 'true',
  };
  const app = serve(site, env);
  const info = async (cookie: string, ip = '', version = '') => {
    const res = await app.request('/app-api/info', {
      headers: { cookie, 'x-real-ip': ip, version },
    });
    return (await res.json()).version;
  };
  const alice = 'uuid=alice; enterpriseUuid=org';
  assert.equal(await info(alice, '192.0.2.1', 'explicit'), 'explicit');
  assert.equal(await info(alice, '192.0.2.1'), 'personal');
  assert.equal(await info('uuid=sam; enterpriseUuid=org', '192.0.2.1'), 'org');
  assert.equal(await info('gray_hash_portal=gray:10', '::ffff:192.0.2.1'), 'internal');
  assert.equal(await info('gray_hash_portal=gray%3A24'), 'gray');
  assert.equal(await info('gray_hash_portal=gray:25'), 'main');
  const headers = { cookie: alice };
  assert.equal(await (await app.request('/', { headers })).text(), '/personal/index.html');
  assert.equal(await (await app.request('/file.js', { headers })).text(), '/main/file.js');
  const allocated = await app.request('/', { headers: { cookie: 'gray_hash_portal=old:10' } });
  const cookie = allocated.headers.get('set-cookie')!;
  assert.match(cookie, /^gray_hash_portal=gray%3A\d{1,2};/);
  const repeated = await app.request('/', { headers: { cookie: cookie.split(';')[0]! } });
  assert.equal(repeated.headers.get('set-cookie'), null);
  assert.equal(await repeated.text(), await allocated.text());

  const server = serve(site, {
    ...env,
    INTERNAL_GRAY_IPS: '127.0.0.1',
    TRUST_REAL_IP_HEADER: 'false',
  });
  const local = await listen(t, getRequestListener(server.fetch));
  const result = await fetch(`${local}/app-api/info`, { headers: { 'x-real-ip': '192.0.2.2' } });
  assert.equal((await result.json()).version, 'internal');
});

test('configured Lane, swimlane and feature services select versions in order and fail back safely', async (t) => {
  const reads: string[] = [];
  const upstream = await listen(t, async (req, res) => {
    const url = req.url!;
    reads.push(url);
    if (url === '/lanes') {
      assert.equal(req.headers.authorization, 'Bearer lane-test');
      assert.equal(req.headers.cookie, undefined);
      return res.end(
        JSON.stringify({
          code: 0,
          data: {
            lanes: [
              { lane: 'preview', services: [{ name: 'portal', version: 42 }] },
              { lane: 'bad', services: [{ name: 'portal', version: '../broken' }] },
            ],
          },
        }),
      );
    }
    if (url.startsWith('/inner/')) {
      assert.equal(req.headers.authorization, undefined);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { appId, user } = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(appId, 'portal');
      assert.equal(user.orgId, 'demo');
      if (user.uuid === 'swim')
        return res.end(
          JSON.stringify({
            data: {
              grayMetadata: { grayVersion: 'swim-gray' },
              swimlaneMetadata: { version: 'swim-main' },
            },
          }),
        );
      return res.writeHead(503).end();
    }
    if (url.startsWith('/middleware/')) {
      return res.end(
        JSON.stringify({
          featureKey: 'portal flag',
          globalEnabled: false,
          whiteList: { userId: ['included', 'excluded'] },
          blackList: { userId: ['excluded'] },
        }),
      );
    }
    res.end(url);
  });
  const app = serve(
    {
      url: upstream,
      swimlaneGray: { enabled: true },
      backendGray: {
        enabled: true,
        featureKey: 'portal flag',
        version: 'feature',
        blackListVersion: 'blacklist',
      },
      canary: [{ enterpriseUuid: 'demo', version: 'fallback' }],
    },
    {
      ASSET_ORIGINS: upstream,
      BACKEND_GRAY_API_BASE_URL: upstream,
      SWIMLANE_GATEWAY_API_URL: upstream,
      LANE_API_URL: `${upstream}/lanes`,
      LANE_API_TOKEN: 'lane-test',
    },
  );
  const get = (path: string, uuid: string, extra: Record<string, string> = {}) =>
    app.request(path, {
      headers: {
        cookie: `uuid=${uuid}; enterpriseUuid=demo`,
        authorization: 'Bearer private',
        ...extra,
      },
    });
  const lane = { 'x-xybot-gray': 'preview', version: 'header' };
  assert.equal(await (await get('/', 'swim', lane)).text(), '/42/index.html');
  assert.equal((await (await get('/app-api/info', 'swim', lane)).json()).version, 'header');
  assert.equal(await (await get('/', 'swim', { lane: 'bad' })).text(), '/swim-gray/index.html');
  assert.equal(
    await (await get('/', 'included', { lane: '../ignore' })).text(),
    '/feature/index.html',
  );
  assert.equal(await (await get('/', 'excluded')).text(), '/blacklist/index.html');
  assert.equal(await (await get('/', 'other')).text(), '/fallback/index.html');
  assert.equal(reads.filter((url) => url === '/lanes').length, 2);
  assert.deepEqual(
    reads.filter((url) => url.startsWith('/middleware/')),
    ['/middleware/grayFeatureRoute/findFeatureRuleConfig?featureKey=portal+flag'],
  );
});

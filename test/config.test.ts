import assert from 'node:assert/strict';
import test from 'node:test';
import { appSchemas, publication, route } from '../src/apps/schema.ts';
import { databaseUrl, loadConfig } from '../src/config.ts';
import { assetUrl } from '../src/gateway.ts';

test('configuration rejects unusable database URLs, tokens, ports and upstream origins', () => {
  assert.throws(() => databaseUrl({}), /DATABASE_URL/);
  assert.throws(() => databaseUrl({ DATABASE_URL: 'mysql://localhost/demo' }));
  assert.equal(databaseUrl({ DATABASE_URL: 'postgres://localhost/db' }), 'postgres://localhost/db');
  assert.throws(() => loadConfig({ ADMIN_TOKEN: 'short' }));
  assert.throws(() => loadConfig({ PORT: '65536' }));
  assert.throws(() => loadConfig({ UPSTREAM_TIMEOUT_MS: '0' }));
  for (const origin of ['file:///tmp', 'https://user:pass@example.org', 'https://api.test/path']) {
    assert.throws(() => loadConfig({ API_ORIGIN: origin }));
  }
  const config = loadConfig({ ASSET_ORIGINS: 'https://CDN.test:443/, http://localhost:8000' });
  assert.deepEqual(config.assetOrigins, ['https://cdn.test', 'http://localhost:8000']);
  assert.equal(config.adminToken, undefined);
  assert.equal(config.apiOrigin, undefined);
});

test('routing keys normalize hosts, ports and path separators, preserving path case', () => {
  assert.deepEqual(route.parse(' https://Example.test:443/docs//vA/ '), {
    host: 'example.test',
    prefix: '/docs/vA',
  });
  assert.deepEqual(route.parse('example.test/'), { host: 'example.test', prefix: '' });
  assert.deepEqual(route.parse('[::1]:3000'), { host: '[::1]:3000', prefix: '' });
  for (const value of [
    '',
    'https://',
    'ftp://bad.test',
    'site.test:65536',
    'user@site.test',
    'site.test?x',
    '*.test',
    'site.test/a#b',
    'site.test/../x',
    'site.test/a%2fb',
  ]) {
    assert.equal(route.safeParse(value).success, false, value);
  }
});

test('app input restricts asset origins, duplicate routes and version changes', () => {
  const { create, update } = appSchemas(['https://cdn.test']);
  const input = { name: 'Demo', domain: 'site.test' };
  const parsed = create.parse({ ...input, url: 'https://CDN.test/apps/demo/' });
  assert.equal(parsed.url, 'https://cdn.test/apps/demo');
  assert.equal(create.safeParse({ ...input, domain: 'site.test, SITE.TEST/' }).success, false);
  for (const url of [
    'https://cdn.test.fake',
    'https://cdn.test@outside.test/',
    'https://user@cdn.test',
    'https://cdn.test/app#version',
    'blob:https://cdn.test/id',
    'file:///etc',
  ]) {
    assert.equal(create.safeParse({ ...input, url }).success, false, url);
  }
  assert.equal(update.safeParse({}).success, false);
  assert.equal(update.safeParse({ version: 'new' }).success, false);
  assert.equal(update.safeParse({ env: { key: 3 } }).success, false);
  assert.equal(publication.safeParse({ version: '../new' }).success, false);
});

test('asset paths stay under the configured origin and version directory', () => {
  const app = {
    appId: 'demo',
    name: 'Example',
    prefix: '/docs',
    type: 'ssg' as const,
    url: 'https://cdn.test/apps/demo',
    version: '1.0.1',
  };
  const origins = ['https://cdn.test'];
  assert.equal(assetUrl(app, '/docs', origins).href, 'https://cdn.test/apps/demo/1.0.1/index.html');
  assert.equal(assetUrl(app, '/docs/a.html', origins).pathname, '/apps/demo/1.0.1/a.html');
  assert.throws(() => assetUrl(app, '/docs/main.js', []));
  for (const path of [
    '/docs/../file.js',
    '/docs/%2E./file.js',
    '/docs/a%2Fb',
    '/docs/%252e%252e/file',
  ]) {
    assert.throws(() => assetUrl(app, path, origins));
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { appSchemas, publication, route } from '../../src/modules/apps/schema.ts';
import { createAppService } from '../../src/modules/apps/service.ts';
import { stubRepository } from '../helpers/repository.ts';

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

test('service indexes all aliases and distinguishes missing apps from empty history', async () => {
  const app = {
    appId: 'docs',
    name: 'Docs',
    domain: 'docs.test,hub.test/docs',
    url: null,
    version: null,
    env: {},
    type: 'spa' as const,
  };
  const service = createAppService(
    stubRepository({
      list: async () => [app],
      history: async (id) => (id === 'docs' ? [] : undefined),
      remove: async () => false,
    }),
  );
  assert.deepEqual(await service.byId(), { docs: app });
  assert.deepEqual(await service.byDomain(), { 'docs.test': app, 'hub.test/docs': app });
  assert.deepEqual(await service.history('docs'), []);
  await assert.rejects(service.history('missing'), { kind: 'missing' });
  await assert.rejects(service.remove('missing'), { kind: 'missing' });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { importedHistory, publication, rollback } from '../../src/modules/apps/releases.ts';
import { appSchemas, route } from '../../src/modules/apps/schema.ts';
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

test('release inputs accept historical payloads without allowing invalid paths or fabricated publish times', () => {
  assert.equal(publication.parse({ version: 0 }).version, '0');
  assert.equal(publication.parse({ publisher: 'alice', version: '' }).version, null);
  assert.equal(publication.parse({ commit: 'test', commitMsg: 'metadata only' }).version, null);
  for (const version of [null, -1, 1.5, '..', 'v1/v2', 'a?b', 'a%2Fb', 'v1#b']) {
    assert.equal(rollback.safeParse({ version }).success, false);
    assert.equal(publication.safeParse({ version }).success, false);
  }
  assert.equal(publication.safeParse({ version: 1, time: '2023-07-21 09:08:07' }).success, false);
  assert.equal(
    importedHistory.safeParse([{ version: 1, time: '2025-02-29 00:00:00' }]).success,
    false,
  );
  assert.equal(importedHistory.safeParse(Array(51).fill({ version: 1 })).success, false);
  assert.equal(
    importedHistory.parse([{ version: 1, time: '2024-02-29 00:00:00' }])[0]?.time,
    '2024-02-29T00:00:00+08:00',
  );
});

test('asset and proxy allowlists are independent, and public env and version policy fields are validated', () => {
  const { update } = appSchemas(['https://static.test'], ['https://upstream.test']);
  assert.equal(update.safeParse({ proxy: { target: 'https://static.test' } }).success, false);
  assert.equal(update.safeParse({ url: 'https://upstream.test' }).success, false);
  assert.equal(
    update.safeParse({ proxy: { target: 'https://upstream.test', secure: false } }).success,
    false,
  );
  assert.equal(
    update.safeParse({ percentCanary: { version: 'v2', percentage: 101 } }).success,
    false,
  );
  assert.equal(
    update.safeParse({ canary: [{ enterpriseUuid: 'org', version: '../v' }] }).success,
    false,
  );
  assert.equal(
    update.safeParse({
      microApps: [{ appId: 'a', url: 'https://upstream.test', version: 1, baseroute: '/' }],
    }).success,
    false,
  );
  assert.equal(update.safeParse({ publicEnvKeys: ['ADMIN_TOKEN'] }).success, false);
  assert.equal(update.safeParse({ publicEnvKeys: ['POSTGRES_URL'] }).success, false);
  assert.equal(update.safeParse({ publicEnvKeys: ['POSTGRES_URL_NON_POOLING'] }).success, false);
  assert.equal(update.safeParse({ publicEnv: { ERROR_WEB_HOOK: 'private' } }).success, false);
  assert.equal(update.safeParse(JSON.parse('{"env":{"__proto__":{"bad":true}}}')).success, false);
  let nested: unknown = 'too deep';
  for (let i = 0; i < 25; i++) nested = { nested };
  assert.equal(update.safeParse({ publicEnv: nested }).success, false);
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
  assert.equal(update.safeParse({ env: { key: 3 } }).success, true);
  assert.equal(update.safeParse({ env: { key: '\0' } }).success, false);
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
    publicEnvKeys: [],
    publishList: [],
    appType: null,
    createType: null,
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

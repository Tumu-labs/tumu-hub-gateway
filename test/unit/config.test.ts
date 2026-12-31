import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { databaseUrl, isNeonUrl, loadConfig, loadEnv } from '../../src/config.ts';

test('overriding DATABASE_URL never inherits an unrelated migration target', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const local = join(dir, '.env.local');
  const base = join(dir, '.env');
  const paths = [local, base];
  await writeFile(
    base,
    'DATABASE_URL=postgres://pool/db\nDATABASE_URL_UNPOOLED=postgres://direct/db\nPORT=4000\n',
  );
  const env: NodeJS.ProcessEnv = {};
  loadEnv(env, paths);
  assert.equal(databaseUrl(env, 'migration'), 'postgres://direct/db');
  await writeFile(local, 'DATABASE_URL=postgres://localhost/test\n');
  const override: NodeJS.ProcessEnv = {};
  loadEnv(override, paths);
  assert.equal(databaseUrl(override, 'migration'), 'postgres://localhost/test');
  assert.equal(override.PORT, '4000');
  const external = { DATABASE_URL: 'postgres://external/test' };
  loadEnv(external, paths);
  assert.equal(databaseUrl(external, 'migration'), 'postgres://external/test');
  const vercel = { POSTGRES_URL: 'postgres://vercel/test' };
  loadEnv(vercel, paths);
  assert.equal(databaseUrl(vercel), vercel.POSTGRES_URL);
  assert.equal(databaseUrl(vercel, 'migration'), vercel.POSTGRES_URL);
});

test('Neon uses the pooled URL at runtime and the direct URL for migrations', () => {
  const pooled = 'postgresql://owner@ep-example-pooler.region.aws.neon.tech/gateway';
  const direct = 'postgresql://owner@ep-example.region.aws.neon.tech/gateway';
  const env = { DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: direct };
  assert.equal(databaseUrl(env), pooled);
  assert.equal(databaseUrl(env, 'migration'), direct);
  assert.equal(databaseUrl({ DATABASE_URL: pooled }, 'migration'), pooled);
  assert.equal(databaseUrl({ DATABASE_URL_UNPOOLED: direct }, 'migration'), direct);
  const vercel = { POSTGRES_URL: pooled, POSTGRES_URL_NON_POOLING: direct };
  assert.equal(databaseUrl(vercel), pooled);
  assert.equal(databaseUrl(vercel, 'migration'), direct);
  assert.equal(
    databaseUrl({ POSTGRES_URL: pooled, DATABASE_URL_UNPOOLED: direct }, 'migration'),
    direct,
  );
  const overridden = { ...vercel, DATABASE_URL: 'postgres://other/db' };
  assert.equal(databaseUrl(overridden), overridden.DATABASE_URL);
  assert.equal(databaseUrl(overridden, 'migration'), overridden.DATABASE_URL);
  assert.throws(() => databaseUrl({ POSTGRES_URL: 'bad' }), /POSTGRES_URL/);
  assert.throws(() => databaseUrl({ DATABASE_URL_UNPOOLED: direct }), /DATABASE_URL/);
  assert.throws(
    () => databaseUrl({ ...env, DATABASE_URL_UNPOOLED: 'invalid' }, 'migration'),
    /DATABASE_URL_UNPOOLED/,
  );
  assert.ok(isNeonUrl(pooled));
  assert.ok(isNeonUrl(direct));
  assert.ok(!isNeonUrl('postgresql://neon.tech.invalid/db'));
  assert.ok(!isNeonUrl('postgresql://localhost/db?application_name=test.neon.tech'));
});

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

test('optional origins, version controls and cache configuration have safe defaults and validate overrides', () => {
  const empty = loadConfig({});
  assert.equal(empty.trustDomainHeader, false);
  assert.equal(empty.trustRealIpHeader, false);
  assert.equal(empty.allowVersionHeader, true);
  assert.equal(empty.htmlCacheTtlMs, 60_000);
  assert.deepEqual(empty.proxyOrigins, []);
  assert.deepEqual(empty.corsOrigins, []);
  assert.deepEqual(empty.alertOrigins, []);
  assert.equal(empty.socketOrigin, undefined);
  const config = loadConfig({
    HTML_CACHE_TTL_MS: '0',
    CND_DOMAIN: 'assets.test',
    CORS_ORIGINS: 'https://site.test/, https://other.test',
    SOCKET_IO_ORIGIN: 'https://socket.test',
    CHATBOT_ORIGIN: 'http://chat.test',
  });
  assert.equal(config.htmlCacheTtlMs, 0);
  assert.equal(config.cdnOrigin, 'https://assets.test');
  assert.equal(config.socketOrigin, 'https://socket.test');
  const disabled = loadConfig({ DISABLE_PROXY: 'true', CHATBOT_ORIGIN: 'http://chat.test' });
  assert.equal(disabled.socketOrigin, undefined);
  assert.equal(disabled.chatbotOrigin, 'http://chat.test');
  assert.deepEqual(config.corsOrigins, ['https://site.test', 'https://other.test']);
  for (const env of [
    { HTML_CACHE_TTL_MS: '-1' },
    { PROXY_ORIGINS: '*' },
    { API_ALERT_ORIGINS: 'file:///local' },
    { SOCKET_IO_ORIGIN: 'ws://socket.test' },
    { AP_APP_ID: '../invalid' },
    { INTERNAL_GRAY_IPS: 'local' },
    { TRUST_DOMAIN_HEADER: 'sometimes' },
    { LANE_API_URL: 'https://user:secret@lane.test/api' },
  ])
    assert.throws(() => loadConfig(env));
});

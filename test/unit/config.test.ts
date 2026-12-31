import assert from 'node:assert/strict';
import test from 'node:test';
import { databaseUrl, loadConfig } from '../../src/config.ts';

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

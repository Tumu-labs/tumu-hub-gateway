import assert from 'node:assert/strict';
import test from 'node:test';
import { assetUrl } from '../../src/modules/hosting/assets.ts';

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
  assert.throws(() => assetUrl(app, '/docs/main.js', []), { kind: 'unavailable' });
  for (const path of [
    '/docs/../file.js',
    '/docs/%2E./file.js',
    '/docs/a%2Fb',
    '/docs/%252e%252e/file',
  ]) {
    assert.throws(() => assetUrl(app, path, origins), { kind: 'invalid' });
  }
});

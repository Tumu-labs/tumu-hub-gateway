import assert from 'node:assert/strict';
import test from 'node:test';
import { assetUrl } from '../../src/modules/hosting/assets.ts';
import { pageSettings, renderHtml } from '../../src/modules/hosting/html.ts';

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
  assert.equal(assetUrl(app, '/docs/v1.2/', origins).pathname, '/apps/demo/1.0.1/v1.2/index.html');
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

test('runtime values stay inside script data and only the initializer is replaced', () => {
  const page = new URL('https://cdn.test/site/v4/index.html');
  const title = '</script><script>alert("not code")</script>&\u2028\u2029';
  const settings = pageSettings(
    {
      appId: 'demo',
      name: 'Demo',
      type: 'spa',
      prefix: '',
      url: page.origin,
      version: 'v4',
      publicEnv: { title, nested: { flag: true }, version: 'ignored', MICRO_APPS: ['ignored'] },
    },
    [page.origin],
  );
  assert.doesNotMatch(settings, /[<>&\u2028\u2029]/);
  assert.deepEqual(JSON.parse(settings), {
    title,
    nested: { flag: true },
    version: 'v4',
    MICRO_APPS: [],
  });
  const input = `<!DOCTYPE html><html><head>
<script type="application/json">"window.YD = untouched"</script>
<script nonce="abc">/* window.YD = keep */ const s="window.YD = keep"; window.YD = {legacy: 1}; init();</script>
<link REL="shortcut icon" href="/logo.svg?a=1&amp;b=2"><link rel="icon" href="https://other.test/a.png">
</head></html>`;
  const result = renderHtml(input, page, settings, true);
  assert.equal(
    result,
    input
      .replace('{legacy: 1}', settings)
      .replace('href="/logo.svg', 'href="https://cdn.test/site/v4/logo.svg'),
  );
  assert.equal(renderHtml(result, page, settings, true), result);
});

test('the renderer leaves ordinary HTML byte-for-byte intact and handles pages without an initializer', () => {
  const page = new URL('https://cdn.test/site/v1/guide/index.html');
  const html =
    '<!doctype html><html lang="zh"><head><title>文档</title></head><body>OK</body></html>';
  assert.equal(renderHtml(html, page, '{}', false), html);
  assert.equal(
    renderHtml(html, page, '{}', true),
    html.replace('<head>', '<head><script>window.YD = {};</script>'),
  );
  const external =
    '<link rel="icon" href="//assets.test/icon.png"><link rel="icon" href="../icon.png">';
  assert.equal(renderHtml(external, page, '{}', false), external);
  const broken = '<script>window.YD = {{template}}</script>';
  assert.equal(renderHtml(broken, page, '{}', false), broken);
});

test('micro app origins are enforced even after the allowlist changes', () => {
  const site = {
    appId: 'demo',
    name: 'Demo',
    type: 'spa' as const,
    prefix: '',
    url: 'https://cdn.test',
    version: 'v1',
    microApps: [
      { appId: 'child', url: 'https://old.test/dist', baseroute: '/child', version: '1' },
    ],
  };
  assert.throws(() => pageSettings(site, ['https://cdn.test']), { kind: 'unavailable' });
});

import { Hono, type Context } from 'hono';
import type { Config } from '../../config.ts';
import { DomainError } from '../../errors.ts';
import { forward } from '../../http/proxy.ts';
import { requestHost } from '../../http/routing.ts';
import { assetBase, type AppProxy } from '../apps/schema.ts';
import type { AppService } from '../apps/service.ts';
import { assetPath, assetUrl, isPagePath, requestPath, validatePath } from './assets.ts';
import { staticFile } from './files.ts';
import { createPageHandler } from './pages.ts';
import { createVersionSelector } from './versions.ts';

async function proxyApp(c: Context, proxy: AppProxy, path: string, config: Config) {
  const target = assetBase(proxy.target, config.proxyOrigins);
  if (!target) throw new DomainError('unavailable', 'App proxy is not available');
  target.pathname = target.pathname.replace(/\/$/, '') + path;
  target.search = new URL(c.req.url).search;
  const response = await forward(c, target, config.upstreamTimeoutMs, { raw: c.req.raw });
  if (config.trustDomainHeader) response.headers.append('Vary', 'Domain');
  return response;
}

export function hostingRoutes(resolve: AppService['resolve'], config: Config) {
  const routes = new Hono();
  const page = createPageHandler(config);
  const selectVersion = createVersionSelector(config);

  routes.get('/app-api/info', async (c) => {
    const base = c.req.header('baseurl') || c.req.header('base-url') || '/';
    const path = requestPath(base.split(/[?#]/)[0] ?? '');
    validatePath(path);
    const app = await resolve(requestHost(c, config.trustDomainHeader), path);
    c.header('Cache-Control', 'no-store');
    if (!app) return c.json({});
    const { version, cookie } = await selectVersion(c, app, 'info');
    if (cookie) c.header('Set-Cookie', cookie);
    return c.json({ name: app.name, id: app.appId, version: version ?? '' });
  });
  routes.all('/app-api/*', (c) => c.notFound());

  routes.on('GET', ['/share/share', '/client/appstore/detail'], (c) => {
    const query = new URL(c.req.url).searchParams;
    query.set('container', c.req.path === '/share/share' ? 'browser' : 'modal');
    return c.redirect(`/embed/application/detail?${query}`, 302);
  });

  routes.all('*', async (c) => {
    const path = requestPath(new URL(c.req.url).pathname);
    validatePath(path);
    const app = await resolve(requestHost(c, config.trustDomainHeader), path);
    if (!app) return c.notFound();
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    const isPage = isPagePath(assetPath(app, path));
    // 旧配置可以同时托管静态文件并将页面交给应用代理；纯代理应用无需发布版本。
    if (app.proxy && (isPage || !read || !app.url || !app.version)) {
      const suffix = app.proxy.stripPrefix ? path.slice(app.prefix.length) || '/' : path;
      return proxyApp(c, app.proxy, suffix, config);
    }
    if (!read) return c.notFound();
    const { version, cookie } = await selectVersion(c, app, isPage ? 'page' : 'file');
    const site = { ...app, version };
    const url = assetUrl(site, path, config.assetOrigins);
    const response = isPage
      ? await page(c, site, url)
      : await staticFile(c, url, config.upstreamTimeoutMs);
    response.headers.append('Vary', 'Version');
    if (config.trustDomainHeader) response.headers.append('Vary', 'Domain');
    if (isPage) {
      response.headers.append('Vary', 'Cookie, Lane, X-XYBOT-Gray');
      if (
        (app.internalCanary?.enabled || cookie) &&
        response.headers.get('cache-control') === 'no-cache'
      ) {
        response.headers.set('Cache-Control', 'private, no-cache');
      }
    }
    if (cookie) response.headers.append('Set-Cookie', cookie);
    return response;
  });
  return routes;
}

import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { LRUCache } from 'lru-cache';
import type { Config } from '../../config.ts';
import { readText } from '../../http/body.ts';
import type { MatchedApp } from '../apps/model.ts';
import { fetchAsset, sanitizeAssetHeaders } from './files.ts';
import { pageSettings, renderHtml } from './html.ts';

interface Page {
  body: string;
  length: number;
  headers: Headers;
  etag: string;
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

function cacheLifetime(headers: Headers, ttl: number) {
  const control = headers.get('cache-control') ?? '';
  if (
    !ttl ||
    headers.has('set-cookie') ||
    /\b(no-cache|no-store|private)\b/i.test(control) ||
    headers.get('content-security-policy')?.includes("'nonce-") ||
    headers
      .get('vary')
      ?.split(',')
      .some((key) => key.trim().toLowerCase() !== 'accept-encoding')
  ) {
    return 0;
  }
  const age = Number(headers.get('age')) || 0;
  for (const match of control.matchAll(/\b(?:s-?maxage|max-age)\s*=\s*"?(\d+)/gi)) {
    ttl = Math.min(ttl, (Number(match[1]) - age) * 1000);
  }
  if (!/\bmax-age\b/i.test(control) && headers.has('expires')) {
    const expires = Date.parse(headers.get('expires')!);
    ttl = Number.isFinite(expires) ? Math.min(ttl, expires - Date.now()) : 0;
  }
  return ttl;
}

function pageResponse(c: Context, page: Page) {
  const headers = new Headers(page.headers);
  headers.set('X-Trace-ID', c.get('requestId'));
  headers.set('ETag', page.etag);
  const validators = c.req
    .header('if-none-match')
    ?.split(',')
    .map((v) => v.trim().replace(/^W\//, ''));
  if (validators?.includes(page.etag) || validators?.includes('*')) {
    return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Length', String(page.length));
  return new Response(c.req.method === 'HEAD' ? null : page.body, { headers });
}

export function createPageHandler(config: Config) {
  const cache = new LRUCache<string, Page>({
    max: 50,
    maxSize: 50 * 1024 * 1024,
    sizeCalculation: (page) => Math.max(1, page.length, page.body.length * 2),
  });

  return async (c: Context, app: MatchedApp, source: URL) => {
    const url = config.cdnOrigin ? new URL(config.cdnOrigin) : source;
    url.pathname = source.pathname;
    const settings = pageSettings(app, config.assetOrigins);
    const key = digest(JSON.stringify([app.appId, app.revision, source.href, url.href, settings]));
    const cached = cache.get(key);
    if (cached) return pageResponse(c, cached);

    const response = await fetchAsset(c, url, config.upstreamTimeoutMs, true);
    const { headers } = response;
    const ttl = cacheLifetime(headers, config.htmlCacheTtlMs);
    sanitizeAssetHeaders(headers);
    if (response.status !== 200) return response;

    const html = await readText(response, 4 * 1024 * 1024);
    const inject = Boolean(
      Object.keys(app.publicEnv ?? {}).length ||
      Object.keys(app.locales ?? {}).length ||
      app.microApps?.length,
    );
    const body = renderHtml(html, source, settings, inject);
    const length = Buffer.byteLength(body);
    if (length > 8 * 1024 * 1024)
      throw new HTTPException(502, { message: 'Rendered HTML exceeds size limit' });
    for (const name of [
      'content-length',
      'accept-ranges',
      'content-range',
      'content-md5',
      'digest',
      'content-digest',
      'repr-digest',
      'last-modified',
      'etag',
      'expires',
      'age',
      'date',
      'x-trace-id',
    ]) {
      headers.delete(name);
    }
    headers.set('Content-Type', 'text/html; charset=UTF-8');
    const page = { body, length, headers, etag: `"${digest(body)}"` };
    if (ttl > 0 && html) cache.set(key, page, { ttl });
    return pageResponse(c, page);
  };
}

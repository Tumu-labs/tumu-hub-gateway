import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import mime from 'mime';
import { forward } from '../../http/proxy.ts';

export async function fetchAsset(c: Context, url: URL, timeoutMs: number, page: boolean) {
  const headers = new Headers();
  if (!page) {
    for (const key of ['if-none-match', 'if-modified-since', 'if-range', 'range']) {
      const value = c.req.header(key);
      if (value) headers.set(key, value);
    }
  }
  // HTML 的校验器和长度基于改写后的响应体生成，不能直接转发源站的 304 或字节范围。
  const response = await forward(
    c,
    url,
    timeoutMs,
    page ? { headers, method: 'GET' } : { headers },
  );
  if (page && (response.status === 206 || response.status === 304)) {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'Incomplete upstream page' });
  }
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'Unexpected asset redirect' });
  }
  return response;
}

export function sanitizeAssetHeaders(headers: Headers) {
  const control = headers.get('cache-control') ?? '';
  const policy = /\bno-store\b/i.test(control)
    ? 'no-store'
    : /\bprivate\b/i.test(control)
      ? 'private, no-cache'
      : 'no-cache';
  headers.delete('Set-Cookie');
  headers.set('Cache-Control', policy);
}

export async function staticFile(c: Context, url: URL, timeoutMs: number) {
  const response = await fetchAsset(c, url, timeoutMs, false);
  const { headers } = response;
  sanitizeAssetHeaders(headers);
  const type = headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (response.ok && (!type || type === 'application/octet-stream' || type === 'text/plain')) {
    headers.set('Content-Type', mime.getType(url.pathname) ?? 'application/octet-stream');
  }
  return response;
}

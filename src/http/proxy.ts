import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { proxy } from 'hono/proxy';

const routingHeader = /^(host|content-length|forwarded|x-real-ip|proxy-connection)$|^x-forwarded-/i;

// 调用者明确选择透传请求流或仅发送允许的请求头。
export async function forward(
  c: Context,
  url: URL,
  timeoutMs: number,
  source: { raw: Request } | { headers: Headers },
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const traceId = c.get('requestId');
  try {
    const response = await proxy(url, {
      ...source,
      method: c.req.method,
      strictConnectionProcessing: true,
      redirect: 'manual',
      signal: AbortSignal.any([c.req.raw.signal, timeout]),
      customFetch(upstream) {
        const remove = [...upstream.headers.keys()].filter((key) => routingHeader.test(key));
        for (const key of remove) upstream.headers.delete(key);
        upstream.headers.set('X-Trace-ID', traceId);
        return fetch(upstream);
      },
    });
    response.headers.set('X-Trace-ID', traceId);
    return response;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(timeout.aborted ? 504 : 502, { cause: error });
  }
}

import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { proxy } from 'hono/proxy';

export const routingHeader =
  /^(host|content-length|forwarded|x-real-ip|proxy-connection|sec-fetch-site|domain)$|^x-forwarded-/i;

// 调用者明确选择透传请求流或仅发送允许的请求头。
export async function forward(
  c: Context,
  url: URL,
  timeoutMs: number,
  source: { raw: Request } | { headers: Headers; method?: 'GET' | 'HEAD' },
) {
  // 业务代理只限制等待响应头的时间。开始转发后，Node 适配器会在断开时取消响应流。
  const timeout = AbortSignal.timeout(timeoutMs);
  const pending = AbortSignal.any([c.req.raw.signal, timeout]);
  const controller = new AbortController();
  const abort = () => controller.abort(pending.reason);
  if (pending.aborted) abort();
  else if ('raw' in source) pending.addEventListener('abort', abort, { once: true });
  const traceId = c.get('requestId');
  try {
    const response = await proxy(url, {
      method: c.req.method,
      ...source,
      strictConnectionProcessing: true,
      redirect: 'manual',
      signal: 'raw' in source ? controller.signal : pending,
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
  } finally {
    pending.removeEventListener('abort', abort);
  }
}

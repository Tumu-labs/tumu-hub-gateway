import type { Context } from 'hono';
import type { Config } from '../../config.ts';
import { requestHost } from '../../http/routing.ts';
import type { AppService } from '../apps/service.ts';

const limit = 64 * 1024;

async function notify(
  c: Context,
  apps: Pick<AppService, 'alertTarget'>,
  config: Config,
  code: string,
) {
  const path = new URL(c.req.url).pathname;
  const app = await apps.alertTarget(requestHost(c, config.trustDomainHeader), path);
  if (!app?.hook) return;
  const hook = URL.parse(app.hook);
  if (
    !hook ||
    !['http:', 'https:'].includes(hook.protocol) ||
    hook.username ||
    hook.password ||
    !config.alertOrigins.includes(hook.origin)
  )
    return;

  // 告警只包含定位所需的字段，避免转发凭据、查询串及可能含敏感数据的错误正文。
  const text = `${app.name} 接口异常 ${code}\n${c.req.method} ${path.slice(0, 256)}\nTrace: ${c.get('requestId')}`;
  const response = await fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text } }),
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(3000, config.upstreamTimeoutMs)),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Alert rejected');
}

export function watchBusinessErrors(
  c: Context,
  response: Response,
  apps: Pick<AppService, 'alertTarget'>,
  config: Config,
) {
  if (
    !response.body ||
    response.status !== 200 ||
    !/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(
      response.headers.get('content-type') ?? '',
    ) ||
    Number(response.headers.get('content-length')) > limit
  )
    return response;

  // 保持背压；只观察小 JSON 响应，SSE 和文件下载不复制、不等待告警发送。
  let size = 0;
  const chunks: Uint8Array[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size <= limit) chunks.push(chunk);
      else chunks.length = 0;
      controller.enqueue(chunk);
    },
    flush() {
      if (!chunks.length) return;
      let result;
      try {
        result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return;
      }
      if (!result || result.success || result.code === 200) return;
      if (result.success !== false && result.code == null) return;
      const raw =
        typeof result.code === 'string' || typeof result.code === 'number'
          ? String(result.code)
          : '';
      const code = /^[\w.-]{1,32}$/.test(raw) ? raw : 'unknown';
      void notify(c, apps, config, code).catch(() => {
        console.warn('API alert failed', { traceId: c.get('requestId') });
      });
    },
  });
  return new Response(response.body.pipeThrough(stream), response);
}

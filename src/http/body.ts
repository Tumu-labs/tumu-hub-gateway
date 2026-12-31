import { HTTPException } from 'hono/http-exception';

// fetch 可能已解压上游响应，不能单靠 Content-Length 限制内存占用。
export async function readText(response: Response, limit: number, signal?: AbortSignal) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    let length = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        cancel();
        throw new HTTPException(502, { message: 'Upstream response exceeds size limit' });
      }
      chunks.push(chunk.value);
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks, length).toString('utf8');
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new HTTPException(timedOut ? 504 : 502, { cause: error });
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

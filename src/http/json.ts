import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ZodType } from 'zod';

export async function readJson<T>(c: Context, schema: ZodType<T>): Promise<T> {
  if (!/^application\/json(\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
    throw new HTTPException(415, { message: 'Expected application/json' });
  }
  const input: unknown = await c.req.json().catch(() => {
    throw new HTTPException(400, { message: 'Invalid JSON' });
  });
  return schema.parse(input);
}

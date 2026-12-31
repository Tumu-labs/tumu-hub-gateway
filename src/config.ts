import { z } from 'zod';

export function databaseUrl(env = process.env): string {
  const url = env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url) || !URL.canParse(url)) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URL');
  }
  return url;
}

const origin = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const url = URL.parse(value);
    if (
      !url ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      ctx.addIssue({ code: 'custom', message: 'Expected an HTTP(S) origin without a path' });
      return z.NEVER;
    }
    return url.origin;
  });

const schema = z.object({
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  adminToken: z
    .string()
    .min(24)
    .max(256)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/)
    .optional(),
  apiOrigin: origin.optional(),
  assetOrigins: z.array(origin),
  upstreamTimeoutMs: z.coerce.number().int().min(1).max(300_000).default(15_000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env = process.env): Config {
  return schema.parse({
    port: env.PORT,
    adminToken: env.ADMIN_TOKEN || undefined,
    apiOrigin: env.API_ORIGIN || undefined,
    assetOrigins: env.ASSET_ORIGINS?.trim() ? env.ASSET_ORIGINS.split(',') : [],
    upstreamTimeoutMs: env.UPSTREAM_TIMEOUT_MS,
  });
}

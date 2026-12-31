import { config, populate } from 'dotenv';
import { z } from 'zod';

export function loadEnv(env = process.env, paths = ['.env.local', '.env']) {
  for (const path of paths) {
    const { parsed, error } = config({ path, processEnv: {}, quiet: true });
    if (error && error.code !== 'ENOENT') throw error;
    if (!parsed) continue;
    // 临时切换数据库时，不能从低优先级文件带入另一个库的迁移地址。
    if (env.DATABASE_URL !== undefined) delete parsed.DATABASE_URL_UNPOOLED;
    populate(env, parsed);
  }
}

export function databaseUrl(
  env = process.env,
  purpose: 'runtime' | 'migration' = 'runtime',
): string {
  const key =
    purpose === 'migration' && env.DATABASE_URL_UNPOOLED ? 'DATABASE_URL_UNPOOLED' : 'DATABASE_URL';
  const url = env[key];
  if (!url || !/^postgres(ql)?:\/\//.test(url) || !URL.parse(url)?.hostname) {
    throw new Error(`${key} must be a PostgreSQL connection URL`);
  }
  return url;
}

export function isNeonUrl(url: string) {
  return new URL(url).hostname.toLowerCase().endsWith('.neon.tech');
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

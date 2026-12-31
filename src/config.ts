import { config, populate } from 'dotenv';
import { z } from 'zod';
import { appId } from './modules/apps/schema.ts';

export function loadEnv(env = process.env, paths = ['.env.local', '.env']) {
  for (const path of paths) {
    const { parsed, error } = config({ path, processEnv: {}, quiet: true });
    if (error && error.code !== 'ENOENT') throw error;
    if (!parsed) continue;
    // 临时切换数据库时，不能从低优先级文件带入另一个库的迁移地址。
    if (env.DATABASE_URL !== undefined || env.POSTGRES_URL !== undefined) {
      delete parsed.DATABASE_URL;
      delete parsed.DATABASE_URL_UNPOOLED;
      delete parsed.POSTGRES_URL;
      delete parsed.POSTGRES_URL_NON_POOLING;
    }
    populate(env, parsed);
  }
}

export function databaseUrl(
  env = process.env,
  purpose: 'runtime' | 'migration' = 'runtime',
): string {
  // Vercel 的 Neon 集成有时只注入 POSTGRES_URL 作为连接池地址。
  let key = env.DATABASE_URL || !env.POSTGRES_URL ? 'DATABASE_URL' : 'POSTGRES_URL';
  if (purpose === 'migration') {
    if (env.DATABASE_URL_UNPOOLED) key = 'DATABASE_URL_UNPOOLED';
    else if (key === 'POSTGRES_URL' && env.POSTGRES_URL_NON_POOLING)
      key = 'POSTGRES_URL_NON_POOLING';
  }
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

const endpoint = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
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
  chatbotOrigin: origin.optional(),
  aiInfraOrigin: origin.optional(),
  socketOrigin: origin.optional(),
  ssoOrigin: origin.optional(),
  proxyOrigins: z.array(origin),
  alertOrigins: z.array(origin),
  corsOrigins: z.array(z.union([z.literal('*'), origin])),
  assetOrigins: z.array(origin),
  cdnOrigin: origin.optional(),
  htmlCacheTtlMs: z.coerce.number().int().min(0).max(86_400_000).default(60_000),
  trustDomainHeader: z.stringbool().default(false),
  allowVersionHeader: z.stringbool().default(true),
  trustRealIpHeader: z.stringbool().default(false),
  internalGrayIps: z.array(z.union([z.ipv4(), z.ipv6()])),
  swimlaneOrigin: origin.optional(),
  backendGrayOrigin: origin.optional(),
  laneApiUrl: endpoint.optional(),
  laneApiToken: z
    .string()
    .regex(/^[\x21-\x7e]+$/)
    .optional(),
  apAppId: appId.optional(),
  upstreamTimeoutMs: z.coerce.number().int().min(1).max(300_000).default(15_000),
});

export type Config = z.infer<typeof schema>;

function list(value?: string) {
  return value?.trim() ? value.split(',').map((s) => s.trim()) : [];
}

export function loadConfig(env = process.env): Config {
  // 旧部署的 DISABLE_PROXY 仅控制 Socket.IO，独立的 HTTP 聊天接口仍可用。
  const disableSocket = env.DISABLE_PROXY ? z.stringbool().parse(env.DISABLE_PROXY) : false;
  return schema.parse({
    port: env.PORT,
    adminToken: env.ADMIN_TOKEN || undefined,
    apiOrigin: env.API_ORIGIN || undefined,
    chatbotOrigin: env.CHATBOT_ORIGIN || undefined,
    aiInfraOrigin: env.AI_INFRA_ORIGIN || undefined,
    socketOrigin: disableSocket
      ? undefined
      : env.SOCKET_IO_ORIGIN || env.CHATBOT_ORIGIN || undefined,
    ssoOrigin: env.SSO_ORIGIN || undefined,
    proxyOrigins: list(env.PROXY_ORIGINS),
    alertOrigins: list(env.API_ALERT_ORIGINS),
    corsOrigins: list(env.CORS_ORIGINS),
    assetOrigins: list(env.ASSET_ORIGINS),
    cdnOrigin: env.CDN_ORIGIN || (env.CND_DOMAIN ? `https://${env.CND_DOMAIN}` : undefined),
    htmlCacheTtlMs: env.HTML_CACHE_TTL_MS || undefined,
    trustDomainHeader: env.TRUST_DOMAIN_HEADER || undefined,
    allowVersionHeader: env.ALLOW_VERSION_HEADER || undefined,
    trustRealIpHeader: env.TRUST_REAL_IP_HEADER || undefined,
    internalGrayIps: list(env.INTERNAL_GRAY_IPS),
    swimlaneOrigin: env.SWIMLANE_GATEWAY_API_URL || undefined,
    backendGrayOrigin: env.BACKEND_GRAY_API_BASE_URL || undefined,
    laneApiUrl: env.LANE_API_URL || undefined,
    laneApiToken: env.LANE_API_TOKEN || undefined,
    apAppId: env.AP_APP_ID || undefined,
    upstreamTimeoutMs: env.UPSTREAM_TIMEOUT_MS,
  });
}

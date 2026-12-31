import { z } from 'zod';
import { importedHistory } from './releases.ts';
import { jsonObject, text, versionInput } from './values.ts';

export const appId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
  .refine((id) => id !== 'list');

// 路由的存储形式为小写 host（含非默认端口）和不带尾斜杠的路径前缀。
export const route = z
  .string()
  .trim()
  .max(512)
  .transform((value, ctx) => {
    const address = /^https?:\/\//i.test(value) ? value : `http://${value}`;
    const url = URL.parse(address);
    if (
      !url ||
      !url.hostname ||
      url.hostname.length > 253 ||
      (!url.hostname.startsWith('[') && !/^[\w-]+(\.[\w-]+)*\.?$/.test(url.hostname)) ||
      /[\s\\@?#%,*]/.test(value) ||
      !/^https?:\/\/(\[[a-f0-9:]+\]|[^/:]+)(:\d+)?(\/|$)/i.test(address) ||
      /\/\.{1,2}(\/|$)/.test(address) ||
      !/^[/A-Za-z0-9._~-]+$/.test(url.pathname)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid domain or path prefix' });
      return z.NEVER;
    }
    return {
      host: url.host,
      prefix: url.pathname.replace(/\/+/g, '/').replace(/\/$/, ''),
    };
  });

const domain = z
  .string()
  .transform((value) => value.split(','))
  .pipe(z.array(route).max(16))
  .refine((routes) => new Set(routes.map((r) => r.host + r.prefix)).size === routes.length);

// 写入配置和实际回源时都检查：运行中允许的源站可能与写入时不同。
export function assetBase(value: string | null, origins: readonly string[]): URL | null {
  if (!value || !/^https?:\/\//i.test(value) || /[?#\\]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || !origins.includes(url.origin) || url.username || url.password) return null;
  return url;
}

function approvedUrl(origins: readonly string[]) {
  return z
    .string()
    .trim()
    .max(2048)
    .transform((value, ctx) => {
      const parsed = assetBase(value, origins);
      if (!parsed) {
        ctx.addIssue({ code: 'custom', message: 'Invalid or unapproved upstream URL' });
        return z.NEVER;
      }
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    });
}

const publicKey = text
  .min(1)
  .max(128)
  .refine(
    (key) =>
      !/^(?:__proto__|ERROR_WEB_HOOK|DATABASE_URL(?:_UNPOOLED)?|POSTGRES_(?:.*URL.*|PASSWORD)|PGPASSWORD|ADMIN_TOKEN|LANE_API_TOKEN)$/i.test(
        key,
      ),
    'Reserved environment key',
  );

const userId = text.min(1).max(256);
const canaryFields = {
  version: versionInput,
  name: text.max(128).optional(),
  description: text.max(1024).optional(),
};
const selection = z.strictObject({
  canary: z
    .array(
      z.strictObject({
        enterpriseUuid: userId,
        version: versionInput,
        users: z.array(z.strictObject({ uuid: userId, version: versionInput })).optional(),
      }),
    )
    .nullish(),
  internalCanary: z.strictObject({ ...canaryFields, enabled: z.boolean() }).nullish(),
  percentCanary: z
    .strictObject({ ...canaryFields, percentage: z.number().min(0).max(100) })
    .nullish(),
  backendGray: z
    .strictObject({
      enabled: z.boolean(),
      featureKey: text.min(1).max(128),
      version: versionInput,
      blackListVersion: versionInput.optional(),
    })
    .nullish(),
  swimlaneGray: z.strictObject({ enabled: z.boolean(), path: text.max(512).optional() }).nullish(),
});

export function appSchemas(assetOrigins: readonly string[], proxyOrigins: readonly string[] = []) {
  const url = approvedUrl(assetOrigins);
  const microApp = z.strictObject({
    appId,
    url,
    version: versionInput,
    baseroute: text.min(1).max(512),
    iframe: z.boolean().optional(),
    destroy: z.boolean().optional(),
    config: jsonObject.optional(),
    locales: jsonObject.optional(),
    name: text.max(128).optional(),
    publisher: text.max(128).optional(),
    commit: text.max(128).optional(),
    commitMsg: text.max(2048).optional(),
    createTime: text.max(64).optional(),
  });
  const fields = selection.extend({
    name: text.trim().min(1).max(128),
    domain,
    url: url.nullable().optional(),
    type: z.enum(['spa', 'ssg']).optional(),
    preservePrefix: z.boolean().optional(),
    env: jsonObject.optional(),
    publicEnv: jsonObject
      .refine(
        (env) => Object.keys(env).every((key) => publicKey.safeParse(key).success),
        'Invalid or reserved public key',
      )
      .optional(),
    publicEnvKeys: z.array(publicKey).max(128).optional(),
    locales: jsonObject.optional(),
    microApps: z.array(microApp).max(64).optional(),
    proxy: z
      .strictObject({
        target: approvedUrl(proxyOrigins),
        changeOrigin: z.literal(true).optional(),
        stripPrefix: z.boolean().optional(),
      })
      .nullable()
      .optional(),
  });
  return {
    create: fields.extend({
      appId: appId.optional(),
      appType: text.min(1).max(64).optional(),
      createType: z.enum(['create', 'exist']).optional(),
      version: versionInput.optional(),
      publishList: importedHistory.optional(),
    }),
    update: fields.partial().refine((patch) => Object.keys(patch).length > 0),
  };
}

export type Route = z.infer<typeof route>;
export type CreateApp = z.infer<ReturnType<typeof appSchemas>['create']>;
export type UpdateApp = z.infer<ReturnType<typeof appSchemas>['update']>;
export type MicroApp = NonNullable<UpdateApp['microApps']>[number];
export type AppProxy = NonNullable<UpdateApp['proxy']>;
export type Selection = z.infer<typeof selection>;

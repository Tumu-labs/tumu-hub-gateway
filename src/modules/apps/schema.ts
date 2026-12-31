import { z } from 'zod';

const text = z.string().refine((value) => value.isWellFormed() && !value.includes('\0'));

export const appId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)
  .refine((id) => id !== 'list');
export const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/);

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

export function appSchemas(assetOrigins: readonly string[]) {
  const url = z
    .string()
    .trim()
    .max(2048)
    .transform((value, ctx) => {
      const parsed = assetBase(value, assetOrigins);
      if (!parsed) {
        ctx.addIssue({ code: 'custom', message: 'Invalid or unapproved asset URL' });
        return z.NEVER;
      }
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    });
  const fields = z.strictObject({
    name: text.trim().min(1).max(128),
    domain,
    url: url.nullable().optional(),
    type: z.enum(['spa', 'ssg']).optional(),
    env: z.record(text, text).optional(),
  });
  return {
    create: fields.extend({ appId: appId.optional(), version: version.optional() }),
    update: fields.partial().refine((patch) => Object.keys(patch).length > 0),
  };
}

export const publication = z.strictObject({
  version,
  publisher: text.trim().max(128).default(''),
  commit: text.max(128).default(''),
  commitMsg: text.max(2048).default(''),
});

export type Route = z.infer<typeof route>;
export type CreateApp = z.infer<ReturnType<typeof appSchemas>['create']>;
export type UpdateApp = z.infer<ReturnType<typeof appSchemas>['update']>;
export type Publication = z.infer<typeof publication>;

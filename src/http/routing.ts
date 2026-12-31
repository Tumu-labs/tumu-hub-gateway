import type { Context } from 'hono';
import { route } from '../modules/apps/schema.ts';

// 只有入口代理能可靠覆盖 domain 时才启用。管理请求的目标始终由授权后的路由参数决定。
export function requestHost(c: Context, trustDomainHeader: boolean) {
  const domain = trustDomainHeader ? c.req.header('domain') : undefined;
  return route.parse(domain || c.req.header('host') || new URL(c.req.url).host).host;
}

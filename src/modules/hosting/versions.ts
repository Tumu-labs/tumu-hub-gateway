import { randomInt } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { generateCookie, getCookie } from 'hono/cookie';
import type { Config } from '../../config.ts';
import type { MatchedApp } from '../apps/model.ts';
import { version } from '../apps/values.ts';
import { remoteVersions } from './remote-versions.ts';

type Selected = { version: string | null; cookie?: string };

function percentage(c: Context, app: MatchedApp, cookies: Record<string, string>): Selected {
  const gray = app.percentCanary;
  if (!gray) return { version: app.version };
  const name = `gray_hash_${app.appId}`;
  const [candidate, value, extra] = cookies[name]?.split(':') ?? [];
  const reuse = candidate === gray.version && extra === undefined && /^\d{1,2}$/.test(value ?? '');
  const bucket = reuse ? Number(value) : randomInt(100);
  return {
    version: bucket < gray.percentage ? gray.version : app.version,
    cookie: reuse
      ? undefined
      : generateCookie(name, `${gray.version}:${bucket}`, {
          maxAge: 30 * 24 * 60 * 60,
          sameSite: 'Lax',
          secure: new URL(c.req.url).protocol === 'https:',
        }),
  };
}

export function createVersionSelector(config: Config) {
  const remote = remoteVersions(config);
  const ips = new Set(config.internalGrayIps.map((ip) => ip.replace(/^::ffff:/i, '')));

  return async (c: Context, app: MatchedApp, kind: 'file' | 'page' | 'info'): Promise<Selected> => {
    const requested = config.allowVersionHeader && c.req.header('version');
    const explicit = requested ? version.parse(requested) : undefined;
    // 旧静态文件只读请求头和当前版本。泳道的显式覆盖仅用于 HTML。
    if (kind === 'file') return { version: explicit ?? app.version };
    if (kind === 'page' && config.laneApiUrl) {
      const lane = c.req.header('x-xybot-gray') || c.req.header('lane');
      const selected = lane && (await remote.lane(lane.trim(), app.appId));
      if (selected) return { version: selected };
    }
    if (explicit) return { version: explicit };

    const cookies = getCookie(c);
    const { uuid: userId = '', enterpriseUuid: orgId = '', tenantId = '' } = cookies;
    const user = { userId, orgId, tenantId };
    if (app.swimlaneGray?.enabled) {
      const selected = await remote.swimlane(app.appId, user);
      if (selected) return { version: selected };
    }
    if (app.backendGray?.enabled) {
      const selected = await remote.backend(app.backendGray, user);
      if (selected) return { version: selected };
    }
    if (userId && orgId) {
      const company = app.canary?.find((item) => item.enterpriseUuid === orgId);
      if (company) {
        const employee = company.users?.find((item) => item.uuid === userId);
        return { version: employee?.version ?? company.version };
      }
    }
    if (app.internalCanary?.enabled && ips.size) {
      const address = config.trustRealIpHeader
        ? c.req.header('x-real-ip')
        : c.env?.incoming
          ? getConnInfo(c).remote.address
          : undefined;
      if (address && ips.has(address.replace(/^::ffff:/i, '')))
        return { version: app.internalCanary.version };
    }
    return percentage(c, app, cookies);
  };
}

import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import { readText } from '../../http/body.ts';
import type { MatchedApp } from '../apps/model.ts';
import { versionInput } from '../apps/values.ts';

const laneResponse = z.object({
  code: z.literal(0),
  data: z.object({
    lanes: z.array(
      z.object({
        lane: z.string(),
        services: z.array(z.object({ name: z.string(), version: z.unknown() })),
      }),
    ),
  }),
});
const swimlaneResponse = z.object({
  data: z.object({
    grayMetadata: z.object({ grayVersion: z.unknown() }).nullish(),
    swimlaneMetadata: z.object({ version: z.unknown() }).nullish(),
  }),
});

const ids = z.object({
  userId: z.array(z.string()).nullish(),
  orgId: z.array(z.string()).nullish(),
  tenantId: z.array(z.string()).nullish(),
});
const rule = z.object({
  featureKey: z.string().optional(),
  globalEnabled: z.boolean(),
  whiteList: ids.nullish(),
  blackList: ids.nullish(),
  startTime: z.string().nullish(),
  endTime: z.string().nullish(),
  percentage: z.number().min(0).max(100).nullish(),
  percentageKey: z.string().nullish(),
});
type Rule = z.infer<typeof rule>;
type User = { userId: string; orgId: string; tenantId: string };

function matches(list: Rule['whiteList'], user: User) {
  return Boolean(
    (user.userId && list?.userId?.includes(user.userId)) ||
    (user.orgId && list?.orgId?.includes(user.orgId)) ||
    (user.tenantId && list?.tenantId?.includes(user.tenantId)),
  );
}

// 后端特性开关使用 Java String.hashCode 的有符号 32 位结果来分配流量。
function bucket(id: string) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (31 * hash + id.charCodeAt(i)) | 0;
  return Math.abs(hash % 100);
}

function featureVersion(rule: Rule, gray: NonNullable<MatchedApp['backendGray']>, user: User) {
  const now = Date.now();
  if (rule.startTime && !(Date.parse(rule.startTime) <= now)) return;
  if (rule.endTime && !(Date.parse(rule.endTime) >= now)) return;
  if (matches(rule.blackList, user)) return gray.blackListVersion;
  if (rule.globalEnabled || matches(rule.whiteList, user)) return gray.version;
  const key = rule.percentageKey;
  if (key !== 'userId' && key !== 'orgId') return;
  if (user[key] && bucket(user[key]) < (rule.percentage ?? 0)) return gray.version;
}

export function remoteVersions(config: Config) {
  // 只访问部署时配置的地址，绝不转发浏览器的凭据或追随跨站重定向。
  async function query<T>(url: URL, schema: z.ZodType<T>, options: RequestInit = {}) {
    const signal = AbortSignal.timeout(Math.min(config.upstreamTimeoutMs, 3000));
    try {
      const response = await fetch(url, { ...options, signal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      return schema.parse(JSON.parse(await readText(response, 1024 * 1024, signal)));
    } catch {
      // 选版服务故障、超时和异常响应都降级到下一条策略。
      return;
    }
  }

  const rules = new LRUCache<string, Rule>({
    max: 64,
    ttl: 10_000,
    async fetchMethod(featureKey) {
      const url = new URL(
        '/middleware/grayFeatureRoute/findFeatureRuleConfig',
        config.backendGrayOrigin,
      );
      url.searchParams.set('featureKey', featureKey);
      const result = await query(url, rule);
      if (!result?.featureKey || result.featureKey === featureKey) return result;
    },
  });
  return {
    async lane(name: string, appId: string) {
      if (!config.laneApiUrl || !/^[\w-]{1,128}$/.test(name)) return;
      const headers = new Headers();
      if (config.laneApiToken) headers.set('Authorization', `Bearer ${config.laneApiToken}`);
      const data = await query(new URL(config.laneApiUrl), laneResponse, { headers });
      const lane = data?.data.lanes.find((item) => item.lane === name);
      const service = lane?.services.find((item) => item.name === appId);
      return versionInput.safeParse(service?.version).data;
    },
    async swimlane(appId: string, user: User) {
      if (!config.swimlaneOrigin) return;
      const url = new URL('/inner/gateway/routing/resolve', config.swimlaneOrigin);
      const { userId: uuid, orgId, tenantId } = user;
      const data = await query(url, swimlaneResponse, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, user: { uuid, orgId, tenantId } }),
      });
      return (
        versionInput.safeParse(data?.data.grayMetadata?.grayVersion).data ??
        versionInput.safeParse(data?.data.swimlaneMetadata?.version).data
      );
    },
    async backend(gray: NonNullable<MatchedApp['backendGray']>, user: User) {
      if (!config.backendGrayOrigin) return;
      const rule = await rules.fetch(gray.featureKey);
      if (rule) return featureVersion(rule, gray, user);
    },
  };
}

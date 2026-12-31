import { and, count, desc, eq, or, sql } from 'drizzle-orm';
import { type Database, postgresCode, writeBatch } from '../../db/client.ts';
import { gatewayTables } from '../../db/schema.ts';
import { DomainError } from '../../errors.ts';
import type { AppRepository } from './model.ts';
import { historyLimit, releaseFields, type Release } from './releases.ts';
import type { Route } from './schema.ts';
import type { JsonObject } from './values.ts';

async function saveConfig(write: () => Promise<{ rowCount: number | null }>) {
  try {
    return (await write()).rowCount === 1;
  } catch (error) {
    if (postgresCode(error) === '23505') {
      throw new DomainError('conflict', 'App ID or domain path already exists', { cause: error });
    }
    throw error;
  }
}

export function createAppRepository(db: Database, schema?: string): AppRepository {
  const { apps, routes, releases } = gatewayTables(schema);
  const fields = {
    appId: apps.appId,
    name: apps.name,
    url: apps.url,
    version: apps.version,
    type: apps.type,
    preservePrefix: apps.preservePrefix,
    locales: apps.locales,
    microApps: apps.microApps,
    proxy: apps.proxy,
    canary: apps.canary,
    internalCanary: apps.internalCanary,
    percentCanary: apps.percentCanary,
    backendGray: apps.backendGray,
    swimlaneGray: apps.swimlaneGray,
  };
  // 应用详情、域名索引、独立历史查询共用同一快照和排序，避免逐应用查询。
  const publishList = sql<Release[]>`ARRAY(
    SELECT r.metadata || jsonb_build_object(
      'version', r.version, 'commit', r.commit_hash, 'commitMsg', r.commit_msg,
      'publisher', r.publisher, 'publishedAt', r.published_at,
      'time', to_char(r.published_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS')
    ) FROM ${releases} AS r WHERE r.app_id = apps.app_id ORDER BY r.id DESC LIMIT ${historyLimit}
  )`;
  const configFields = {
    ...fields,
    env: apps.env,
    publicEnv: apps.publicEnv,
    publicEnvKeys: apps.publicEnvKeys,
    appType: apps.appType,
    createType: apps.createType,
    publishList,
    domain: sql<string>`(SELECT string_agg(host || prefix, ',' ORDER BY host, prefix)
      FROM ${routes} AS bindings WHERE bindings.app_id = apps.app_id)`,
  };

  // 只在完整路径段边界匹配，避免 /docs 命中 /docs-old。
  const match = (host: string, path: string) =>
    and(
      eq(routes.host, host),
      or(eq(routes.prefix, path), sql`starts_with(${path}, ${routes.prefix} || '/')`),
    );
  const longest = desc(sql`length(${routes.prefix})`);

  // 批量事务无法在语句之间分支。应用不存在时 SELECT 返回零行，不会创建孤立路由。
  const insertRoutes = (id: string, domain: Route[]) => sql`
    INSERT INTO ${routes} (app_id, host, prefix)
    SELECT a.app_id, r.host, r.prefix FROM ${apps} AS a
    CROSS JOIN jsonb_to_recordset(${JSON.stringify(domain)}::jsonb) AS r(host text, prefix text)
    WHERE a.app_id = ${id} ORDER BY r.host, r.prefix`;

  return {
    async count() {
      // 读取新增的非空列，使仅迁移到 001 的实例在健康检查时明确返回未就绪。
      const [row] = await db.select({ count: count(apps.preservePrefix) }).from(apps);
      return row!.count;
    },

    async list() {
      return db.select(configFields).from(apps).orderBy(desc(apps.createdAt), apps.appId);
    },

    async find(id) {
      const [row] = await db.select(configFields).from(apps).where(eq(apps.appId, id));
      return row;
    },

    async findByDomain({ host, prefix }) {
      const [row] = await db
        .select(configFields)
        .from(apps)
        .innerJoin(routes, eq(routes.appId, apps.appId))
        .where(match(host, prefix))
        .orderBy(longest)
        .limit(1);
      return row;
    },

    async resolve(host, path) {
      const [row] = await db
        .select({
          ...fields,
          prefix: routes.prefix,
          revision: sql<string>`${apps.updatedAt}::text`,
          // 私有 env 留在数据库，仅返回显式指定的公开键。publicEnv 优先。
          publicEnv: sql<JsonObject>`coalesce((
            SELECT jsonb_object_agg(k, apps.env -> k)
            FROM unnest(apps.public_env_keys) k
            WHERE apps.env ? k AND k <> 'ERROR_WEB_HOOK'
          ), '{}'::jsonb) || apps.public_env`,
        })
        .from(apps)
        .innerJoin(routes, eq(routes.appId, apps.appId))
        .where(match(host, path))
        .orderBy(longest)
        .limit(1);
      return row;
    },

    async alertTarget(host, path) {
      const [row] = await db
        .select({ name: apps.name, hook: sql<string | null>`${apps.env} ->> 'ERROR_WEB_HOOK'` })
        .from(apps)
        .innerJoin(routes, eq(routes.appId, apps.appId))
        .where(match(host, path))
        .orderBy(longest)
        .limit(1);
      return row;
    },

    async create(id, { domain, publishList = [], ...input }) {
      const insert = db.insert(apps).values({
        ...input,
        appId: id,
        type: input.type ?? (input.appType === 'ssg' ? 'ssg' : 'spa'),
        preservePrefix: input.preservePrefix ?? Boolean(input.appType || input.createType),
        version: input.version ?? publishList.find((item) => item.version)?.version,
      });
      const statements = [insertRoutes(id, domain)];
      if (publishList.length) {
        // 旧列表最新在前，按相反顺序分配自增 ID，保留同秒内的原始顺序。
        const records = publishList.toReversed().map(({ time, publishedAt, ...entry }) => ({
          ...releaseFields(entry),
          appId: id,
          publishedAt: publishedAt || time ? new Date((publishedAt ?? time)!) : undefined,
        }));
        statements.push(db.insert(releases).values(records).getSQL());
      }
      await saveConfig(() => writeBatch(db, insert, ...statements));
    },

    async update(id, { domain, ...patch }) {
      const update = db
        .update(apps)
        .set({ ...patch, updatedAt: sql`now()` })
        .where(eq(apps.appId, id));
      if (!domain) return (await update).rowCount === 1;
      const remove = db.delete(routes).where(eq(routes.appId, id));
      return saveConfig(() => writeBatch(db, update, remove, insertRoutes(id, domain)));
    },

    async remove(id) {
      const result = await db.delete(apps).where(eq(apps.appId, id));
      return result.rowCount === 1;
    },

    async publish(id, release) {
      const { version, publisher, commit, commitMsg, metadata } = releaseFields(release);
      // 即使只写历史也要取得行锁，保证发布顺序；不切换版本时保留页面缓存。
      const { rowCount } = await db.execute(sql`
        WITH updated AS (
          UPDATE ${apps} SET version = coalesce(${version}, version),
            updated_at = CASE WHEN ${version}::text IS NULL THEN updated_at ELSE clock_timestamp() END
          WHERE app_id = ${id} RETURNING app_id
        )
        INSERT INTO ${releases} (app_id, version, commit_hash, commit_msg, publisher, metadata)
        SELECT app_id, ${version}, ${commit}, ${commitMsg}, ${publisher}, ${JSON.stringify(metadata)}::jsonb
        FROM updated`);
      return rowCount === 1;
    },

    async history(id) {
      const [row] = await db.select({ publishList }).from(apps).where(eq(apps.appId, id));
      return row?.publishList;
    },

    async rollback(id, version) {
      // 校验与切换在同一条语句完成。回滚不重写历史也不伪造新发布。
      const { rows } = await writeBatch<{ result: 'updated' | 'missing' | 'invalid' }>(
        db,
        sql`
        WITH changed AS (
          UPDATE ${apps} SET version = ${version}, updated_at = clock_timestamp()
          WHERE app_id = ${id} AND ${version} IN (
            SELECT version FROM ${releases} WHERE app_id = ${id} ORDER BY id DESC LIMIT ${historyLimit}
          ) RETURNING app_id
        )
        SELECT CASE WHEN EXISTS (SELECT 1 FROM changed) THEN 'updated'
          WHEN EXISTS (SELECT 1 FROM ${apps} WHERE app_id = ${id}) THEN 'invalid'
          ELSE 'missing' END AS result`,
      );
      return rows[0]!.result;
    },
  };
}

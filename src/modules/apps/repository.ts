import { and, count, desc, eq, or, sql } from 'drizzle-orm';
import { type Database, postgresCode, writeBatch } from '../../db/client.ts';
import { gatewayTables } from '../../db/schema.ts';
import { DomainError } from '../../errors.ts';
import type { AppRepository, Release } from './model.ts';
import type { Route } from './schema.ts';

async function saveConfig(write: () => Promise<boolean>) {
  try {
    return await write();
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
  };
  const configFields = {
    ...fields,
    env: apps.env,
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
      const [row] = await db.select({ count: count() }).from(apps);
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
        .select({ ...fields, prefix: routes.prefix })
        .from(apps)
        .innerJoin(routes, eq(routes.appId, apps.appId))
        .where(match(host, path))
        .orderBy(longest)
        .limit(1);
      return row;
    },

    async create(id, { domain, ...input }) {
      const insert = db.insert(apps).values({ ...input, appId: id });
      await saveConfig(() => writeBatch(db, insert, insertRoutes(id, domain)));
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
      // 更新当前版本和追加历史共用一条语句；同一应用的并发发布由行锁串行化。
      const { rowCount } = await db.execute(sql`
        WITH updated AS (
          UPDATE ${apps} SET version = ${release.version}, updated_at = now()
          WHERE app_id = ${id} RETURNING app_id, version
        )
        INSERT INTO ${releases} (app_id, version, commit_hash, commit_msg, publisher)
        SELECT app_id, version, ${release.commit}, ${release.commitMsg}, ${release.publisher} FROM updated`);
      return rowCount === 1;
    },

    async history(id) {
      const { rows } = await db.execute<{ history: Release[] }>(sql`
        SELECT ARRAY(
          SELECT json_build_object('version', version, 'commit', commit_hash,
            'commitMsg', commit_msg, 'publisher', publisher, 'time', published_at)
          FROM ${releases} WHERE app_id = ${id} ORDER BY id DESC LIMIT 50
        ) AS history FROM ${apps} WHERE app_id = ${id}`);
      return rows[0]?.history;
    },
  };
}

import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { transaction } from '../../db/pool.ts';
import { DomainError } from '../../errors.ts';
import type { App, AppRepository, MatchedApp, Release } from './model.ts';
import type { Route } from './schema.ts';

const fields = `a.app_id AS "appId", a.name, a.url, a.version, a.type`;
const configFields = `${fields}, a.env,
  (SELECT string_agg(host || prefix, ',' ORDER BY host, prefix)
   FROM app_routes WHERE app_id = a.app_id) AS domain`;

// 只在完整路径段边界匹配，避免 /docs 命中 /docs-old。
const matchRoute = `
  FROM app_routes r JOIN apps a USING (app_id)
  WHERE r.host = $1 AND (r.prefix = $2 OR starts_with($2, r.prefix || '/'))
  ORDER BY length(r.prefix) DESC LIMIT 1`;

async function insertRoutes(client: PoolClient, id: string, routes: Route[]) {
  await client.query(
    `INSERT INTO app_routes (app_id, host, prefix)
     SELECT $1, host, prefix FROM unnest($2::text[], $3::text[]) AS r(host, prefix)
     ORDER BY host, prefix`,
    [id, routes.map((r) => r.host), routes.map((r) => r.prefix)],
  );
}

async function saveConfig<T>(db: Pool, write: (client: PoolClient) => Promise<T>) {
  try {
    return await transaction(db, write);
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505') {
      throw new DomainError('conflict', 'App ID or domain path already exists', { cause: error });
    }
    throw error;
  }
}

export function createAppRepository(db: Pool): AppRepository {
  return {
    async count() {
      const { rows } = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM apps');
      return rows[0]!.count;
    },

    async list() {
      const { rows } = await db.query<App>(
        `SELECT ${configFields} FROM apps a ORDER BY created_at DESC, app_id`,
      );
      return rows;
    },

    async find(id) {
      const { rows } = await db.query<App>(`SELECT ${configFields} FROM apps a WHERE app_id = $1`, [
        id,
      ]);
      return rows[0];
    },

    async findByDomain({ host, prefix }) {
      const { rows } = await db.query<App>(`SELECT ${configFields} ${matchRoute}`, [host, prefix]);
      return rows[0];
    },

    async resolve(host, path) {
      const { rows } = await db.query<MatchedApp>(`SELECT ${fields}, r.prefix ${matchRoute}`, [
        host,
        path,
      ]);
      return rows[0];
    },

    async create(id, input) {
      await saveConfig(db, async (client) => {
        await client.query(
          `INSERT INTO apps (app_id, name, url, version, type, env) VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, input.name, input.url, input.version, input.type ?? 'spa', input.env ?? {}],
        );
        await insertRoutes(client, id, input.domain);
      });
    },

    async update(id, patch) {
      return saveConfig(db, async (client) => {
        const { rowCount } = await client.query(
          `UPDATE apps SET name = coalesce($2, name), type = coalesce($3, type),
             url = CASE WHEN $4 THEN $5 ELSE url END, env = coalesce($6, env), updated_at = now()
           WHERE app_id = $1`,
          [id, patch.name, patch.type, patch.url !== undefined, patch.url, patch.env],
        );
        if (rowCount && patch.domain) {
          await client.query('DELETE FROM app_routes WHERE app_id = $1', [id]);
          await insertRoutes(client, id, patch.domain);
        }
        return rowCount === 1;
      });
    },

    async remove(id) {
      const { rowCount } = await db.query('DELETE FROM apps WHERE app_id = $1', [id]);
      return rowCount === 1;
    },

    async publish(id, release) {
      // 更新当前版本和追加历史共用一条语句；同一应用的并发发布由行锁串行化。
      const { rowCount } = await db.query(
        `WITH updated AS (
           UPDATE apps SET version = $2, updated_at = now() WHERE app_id = $1 RETURNING app_id
         )
         INSERT INTO app_releases (app_id, version, commit_hash, commit_msg, publisher)
         SELECT app_id, $2, $3, $4, $5 FROM updated`,
        [id, release.version, release.commit, release.commitMsg, release.publisher],
      );
      return rowCount === 1;
    },

    async history(id) {
      const { rows } = await db.query<{ history: Release[] }>(
        `SELECT ARRAY(
           SELECT json_build_object('version', version, 'commit', commit_hash,
             'commitMsg', commit_msg, 'publisher', publisher, 'time', published_at)
           FROM app_releases WHERE app_id = $1 ORDER BY id DESC LIMIT 50
         ) AS history FROM apps WHERE app_id = $1`,
        [id],
      );
      return rows[0]?.history;
    },
  };
}

import { neon } from '@neondatabase/serverless';
import { DrizzleQueryError, type SQLWrapper } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/neon-http';
import { drizzle as postgres } from 'drizzle-orm/node-postgres';
import { isNeonUrl } from '../config.ts';
import { createPool } from './pool.ts';

export function createDatabase(url: string) {
  if (!isNeonUrl(url)) return postgres({ client: createPool(url) });

  const client = neon(url, {
    // 只影响 HTTP 批量事务，保证更新不存在的应用时后续语句也看不到并发创建的同名应用。
    isolationLevel: 'RepeatableRead',
    fetchOptions: {
      redirect: 'error',
      get signal() {
        return AbortSignal.timeout(15_000);
      },
    },
  });
  return drizzle({ client });
}

export type Database = ReturnType<typeof createDatabase>;

export async function closeDatabase(db: Database) {
  if (!('batch' in db)) await db.$client.end();
}

export function postgresCode(error: unknown) {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  return cause instanceof Error && 'code' in cause ? cause.code : undefined;
}

// Neon HTTP 不支持交互式事务。一次提交全部语句，以首条写入的行数判断是否命中应用。
export async function writeBatch(db: Database, first: SQLWrapper, ...rest: SQLWrapper[]) {
  if (!('batch' in db)) {
    return db.transaction(async (tx) => {
      const result = await tx.execute(first);
      if (!result.rowCount) return false;
      for (const statement of rest) await tx.execute(statement);
      return true;
    });
  }

  for (let attempt = 0; ; attempt++) {
    try {
      const [result] = await db.batch([
        db.execute(first),
        ...rest.map((statement) => db.execute(statement)),
      ]);
      return result.rowCount === 1;
    } catch (error) {
      // 只重试 PostgreSQL 已明确回滚的序列化冲突，网络错误的提交结果未知。
      if (postgresCode(error) !== '40001' || attempt >= 2) throw error;
    }
  }
}

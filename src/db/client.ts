import { neon } from '@neondatabase/serverless';
import { DrizzleQueryError, type SQLWrapper } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/neon-http';
import { drizzle as postgres } from 'drizzle-orm/node-postgres';
import { isNeonUrl } from '../config.ts';
import { DomainError } from '../errors.ts';
import { createPool } from './pool.ts';

export function createDatabase(url: string) {
  if (!isNeonUrl(url)) return postgres({ client: createPool(url) });

  const client = neon(url, {
    // 只影响 HTTP 批量事务。与下方 pg 事务使用相同的隔离级别。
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

// 使用同一快照校验和写入。即使只有一条 SQL，回滚等待并发发布时也必须重新校验历史。
// Neon HTTP 无法在语句之间分支，后续语句本身须在首条未命中时保持无副作用。
export async function writeBatch<Row extends Record<string, unknown>>(
  db: Database,
  first: SQLWrapper,
  ...rest: SQLWrapper[]
) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (!('batch' in db)) {
        return await db.transaction(
          async (tx) => {
            const result = await tx.execute<Row>(first);
            if (result.rowCount) {
              for (const statement of rest) await tx.execute(statement);
            }
            return result;
          },
          { isolationLevel: 'repeatable read' },
        );
      }
      const [result] = await db.batch([
        db.execute<Row>(first),
        ...rest.map((statement) => db.execute(statement)),
      ]);
      return result;
    } catch (error) {
      // 只重试 PostgreSQL 已明确回滚的序列化冲突，网络错误的提交结果未知。
      if (postgresCode(error) !== '40001') throw error;
      if (attempt >= 2) {
        throw new DomainError('conflict', 'Concurrent change; retry the request', { cause: error });
      }
    }
  }
}

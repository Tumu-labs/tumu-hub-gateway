import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { loadEnv } from '../../src/config.ts';
import { closeDatabase, createDatabase } from '../../src/db/client.ts';
import { createPool } from '../../src/db/pool.ts';

loadEnv();

// 始终显式指定测试库，每个用例只操作自己创建的 schema。
export async function database(t: TestContext) {
  const connection = process.env.TEST_DATABASE_URL;
  assert.ok(connection, 'Set TEST_DATABASE_URL to run the PostgreSQL integration tests');
  const schema = `gateway_test_${randomUUID().replaceAll('-', '')}`;
  const admin = createPool(connection);
  const url = new URL(connection);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.href);
  const db = createDatabase(connection);
  t.after(async () => {
    try {
      await Promise.all([pool.end(), closeDatabase(db)]);
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const { rows } = await pool.query('SELECT current_schema()');
  assert.equal(rows[0].current_schema, schema);
  return { pool, db, schema };
}

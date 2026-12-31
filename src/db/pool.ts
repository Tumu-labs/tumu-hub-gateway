import { Pool, type PoolClient } from 'pg';

export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    application_name: 'tumu-hub-gateway',
    connectionTimeoutMillis: 3_000,
    statement_timeout: 10_000,
  });
  pool.on('error', (error) => console.error('Idle PostgreSQL connection failed:', error.message));
  return pool;
}

export async function transaction<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 连接已不可用时保留原始异常，并阻止该连接被下一次请求复用。
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

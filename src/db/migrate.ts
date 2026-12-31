import { readdir, readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { databaseUrl, loadEnv } from '../config.ts';
import { createPool, transaction } from './pool.ts';

const directory = new URL('../../migrations/', import.meta.url);

export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(directory)).filter((file) => /^\d+_.*\.sql$/.test(file)).sort();
  return transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tumu-hub-gateway:migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS gateway_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ name: string }>('SELECT name FROM gateway_migrations');
    const pending = files.filter((file) => !rows.some((row) => row.name === file));
    for (const file of pending) {
      await client.query(await readFile(new URL(file, directory), 'utf8'));
      await client.query('INSERT INTO gateway_migrations (name) VALUES ($1)', [file]);
    }
    return pending;
  });
}

if (import.meta.main) {
  loadEnv();
  const pool = createPool(databaseUrl(process.env, 'migration'));
  try {
    const files = await migrate(pool);
    console.log(files.length ? `Applied: ${files.join(', ')}` : 'Database is up to date');
  } finally {
    await pool.end();
  }
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from '../../src/db/migrate.ts';
import { createAppRepository } from '../../src/modules/apps/repository.ts';
import { database } from '../helpers/database.ts';

test('rollback rechecks history if a concurrent publish pushes the target out of the latest 50', async (t) => {
  const db = await database(t);
  await migrate(db.pool);
  const repo = createAppRepository(db.db, db.schema);
  await repo.create('site', {
    name: 'Site',
    domain: [{ host: 'site.test', prefix: '' }],
    publishList: Array.from({ length: 50 }, (_, i) => ({
      version: String(50 - i),
      publisher: '',
      commit: '',
      commitMsg: '',
    })),
  });
  const publisher = await db.pool.connect();
  try {
    await publisher.query('BEGIN');
    await publisher.query(`
      UPDATE apps SET version = '51' WHERE app_id = 'site';
      INSERT INTO app_releases (app_id, version, commit_hash, commit_msg, publisher)
      VALUES ('site', '51', '', '', '');
    `);
    async function commitAfterLockWait() {
      // 先确认回滚确实在等本事务的行锁，避免以固定延时猜测两次写入的顺序。
      await t.waitFor(
        async () => {
          const waiting = await publisher.query(`
          SELECT 1 FROM pg_locks
          WHERE transactionid = pg_current_xact_id()::xid AND NOT granted`);
          assert.equal(waiting.rowCount, 1);
        },
        { timeout: 6000 },
      );
      await publisher.query('COMMIT');
    }
    const [outcome] = await Promise.all([repo.rollback('site', '1'), commitAfterLockWait()]);
    assert.equal(outcome, 'invalid');
  } catch (error) {
    await publisher.query('ROLLBACK');
    throw error;
  } finally {
    publisher.release();
  }
  const site = await repo.find('site');
  assert.equal(site?.version, '51');
  assert.equal(site.publishList.length, 50);
  assert.equal(site.publishList.at(-1)?.version, '2');
});

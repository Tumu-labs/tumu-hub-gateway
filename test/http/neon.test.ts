import assert from 'node:assert/strict';
import test from 'node:test';
import { closeDatabase, createDatabase } from '../../src/db/client.ts';
import { createAppRepository } from '../../src/modules/apps/repository.ts';

const url = 'postgresql://owner@ep-example-pooler.region.aws.neon.tech/gateway';
const domain = [{ host: 'site.test', prefix: '/docs' }];

test('Neon batches route changes and retries a rolled-back transaction with a fresh timeout', async (t) => {
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init);
    if (requests.length === 1) {
      return Response.json({ code: '40001', message: 'serialization failure' }, { status: 400 });
    }
    const result = { rowCount: 1, fields: [], rows: [] };
    return Response.json({ results: [result, result, result] });
  });
  const db = createDatabase(url);
  t.after(() => closeDatabase(db));
  const repository = createAppRepository(db, 'gateway_test');
  assert.equal(await repository.update('site', { name: 'New', domain }), true);
  assert.equal(requests.length, 2);
  const [first, retry] = requests;
  assert.ok(first?.signal instanceof AbortSignal);
  assert.notEqual(first.signal, retry?.signal);
  assert.equal(first.redirect, 'error');
  assert.equal(new Headers(first.headers).get('Neon-Batch-Isolation-Level'), 'RepeatableRead');
  assert.equal(first.body, retry?.body);
  const { queries } = JSON.parse(String(first.body));
  assert.equal(queries.length, 3);
  assert.match(queries[0].query, /update "gateway_test"\."apps"/i);
  assert.match(queries[1].query, /delete from "gateway_test"\."app_routes"/i);
  assert.match(queries[2].query, /insert into "gateway_test"\."app_routes"/i);
  assert.ok(queries[2].params.includes(JSON.stringify(domain)));
});

test('Neon maps unique violations to conflicts and never retries an uncertain commit', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: '23505', message: 'unique violation' }, { status: 400 }),
  );
  const db = createDatabase(url);
  t.after(() => closeDatabase(db));
  const repository = createAppRepository(db);
  const create = () => repository.create('site', { name: 'Site', domain });
  await assert.rejects(create, { kind: 'conflict' });
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => {
    throw new Error('network connection lost');
  });
  await assert.rejects(create, /network connection lost/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Neon uses repeatable read for rollback and reports repeated serialization conflicts', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('Neon-Batch-Isolation-Level'), 'RepeatableRead');
    const { queries } = JSON.parse(String(init.body));
    assert.equal(queries.length, 1);
    assert.match(queries[0].query, /FROM "gateway_test"\."app_releases"/);
    return Response.json({ code: '40001', message: 'serialization failure' }, { status: 400 });
  });
  const db = createDatabase(url);
  t.after(() => closeDatabase(db));
  const repo = createAppRepository(db, 'gateway_test');
  await assert.rejects(repo.rollback('site', 'v2'), { kind: 'conflict' });
  assert.equal(fetch.mock.callCount(), 3);
});

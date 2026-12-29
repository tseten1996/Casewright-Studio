import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
  dbAssertionsDigest, postgresReadOnlyAdapter, runDbAssertions, sqliteReadOnlyAdapter, validateDbAssertions,
  type DbAdapter, type DbAssertionSpec,
} from '../src/db-assertions.js';
import { proofStore } from '../src/proof-store.js';
import { RunnerRegistry, runScenario, type ScenarioRunner, type ScenarioRunOptions } from '../src/scenario-runner.js';
import { scenarioDigest, type Scenario } from '../src/scenario.js';

const untouched: DbAdapter = { query: async () => assert.fail('The database must not be reached') };

function check(sql: string, params: DbAssertionSpec['params'] = [], count = 1): DbAssertionSpec {
  return { name: 'orders', sql, params, assertions: [{ check: 'equals', path: '/count', value: count }] };
}

async function database(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'casewright-db-'));
  const file = join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER REFERENCES customers (id), item TEXT UNIQUE, status TEXT);
    INSERT INTO customers VALUES (1);
    INSERT INTO orders VALUES (7, 1, 'lamp', 'paid')`);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { db, file };
}

test('write statements and injected statements never reach the database', async () => {
  for (const sql of [
    'INSERT INTO orders (id) VALUES (1)', 'UPDATE orders SET id = 2', 'delete from orders', 'DROP TABLE orders',
    'REPLACE INTO orders (id) VALUES (1)', 'TRUNCATE orders', 'PRAGMA user_version = 2', 'ATTACH ? AS other',
    'VACUUM', 'BEGIN', 'COPY orders TO STDOUT', 'EXPLAIN ANALYZE DELETE FROM orders',
    'WITH old AS (SELECT 1) DELETE FROM orders', 'WITH old AS (DELETE FROM orders RETURNING id) SELECT id FROM old',
    'WITH old AS (SELECT 1)REPLACE INTO orders (id) SELECT 1', 'SELECT id INTO copied FROM orders',
    'SELECT id FROM orders FOR UPDATE', 'SELECT 1; DROP TABLE orders', 'SELECT 1; SELECT 2',
    'SELECT 1 -- DROP TABLE orders', 'SELECT /* */ 1', "SELECT id FROM orders WHERE item = 'lamp'",
    'SELECT [a"] ; DELETE FROM orders "]', 'SELECT `a"`; DELETE FROM orders "`', 'SELECT "a',
    'SELECT $$a$$', 'SELECT $x$a$x$', 'SELECT 1 \\ 2', 'SELECT 1\u0000', 'SELECT 1 \u202e', '', ' ',
  ]) await assert.rejects(runDbAssertions([check('SELECT 1'), check(sql)], untouched), /dbAssertions\[1\]/, sql);
});

test('quoted identifiers and names that contain a keyword are readable', () => {
  for (const sql of [
    'SELECT "update", updated_at FROM orders', 'WITH o AS (SELECT id FROM orders) SELECT count(*) FROM o',
    '\n select replace(item, ?, ?) from orders', 'SELECT count(*)::int AS n FROM orders WHERE id = $1',
  ]) assert.equal(validateDbAssertions([check(sql)])[0].sql, sql);
});

test('credentials and malformed checks are rejected', async () => {
  const connection = 'postgres://app:hunter2@db.example.org/app';
  for (const spec of [
    { ...check('SELECT 1'), name: connection }, check('SELECT ?', [connection]),
    check('SELECT ?', ['host=localhost password=hunter2']), check(`SELECT "${connection}"`),
    { ...check('SELECT 1'), connection }, { ...check('SELECT 1'), assertions: [{ check: 'equals', path: '/rows/0/url', value: connection }] },
    { ...check('SELECT 1'), assertions: [] }, { ...check('SELECT 1'), params: [NaN] },
  ]) await assert.rejects(runDbAssertions([spec], untouched), (error: Error) => !error.message.includes('hunter2'));
  await assert.rejects(runDbAssertions([], untouched), /dbAssertions/);
});

test('rows, counts, duplicates and references are checked with parameters', async t => {
  const { db, file } = await database(t);
  const adapter = sqliteReadOnlyAdapter(file);
  const orphans = check('SELECT o.id FROM orders o LEFT JOIN customers c ON c.id = o.customer WHERE c.id IS NULL', [], 0);
  const specs: DbAssertionSpec[] = [
    { ...check('SELECT id, status FROM orders WHERE item = ?', ['lamp']), assertions: [
      { check: 'equals', path: '/rows', value: [{ id: 7, status: 'paid' }] },
      { check: 'equals', path: '/count', value: 1 },
    ] },
    check('SELECT item FROM orders GROUP BY item HAVING count(*) > ?', [1], 0),
    check('SELECT id FROM orders WHERE item = ?', ["x' OR 1=1; DROP TABLE orders"], 0),
    orphans,
  ];
  const result = await runDbAssertions(specs, adapter);
  assert.equal(result.passed, true);
  assert.deepEqual(result.checks.map(item => item.count), [1, 0, 0, 0]);

  db.exec('PRAGMA foreign_keys = OFF; INSERT INTO orders VALUES (8, 99, NULL, NULL)');
  assert.deepEqual(await runDbAssertions([orphans], adapter), {
    passed: false, message: 'Database check "orders" failed at /count.',
    checks: [{ name: 'orders', passed: false, count: 1, results: [
      { check: 'equals', path: '/count', value: 0, passed: false },
    ] }],
  });
});

test('a failed check never quotes stored values', async t => {
  const { file } = await database(t);
  const spec = { ...check('SELECT item AS password FROM orders'),
    assertions: [{ check: 'equals', path: '/rows', value: [] }] } as DbAssertionSpec;
  const result = await runDbAssertions([spec], sqliteReadOnlyAdapter(file));
  assert.equal(result.passed, false);
  assert.ok(!JSON.stringify(result).includes('lamp'));
});

test('a SQLite parameter without a value cannot match nothing silently', async t => {
  const { file } = await database(t);
  const adapter = sqliteReadOnlyAdapter(file);
  for (const [sql, params] of [
    ['SELECT id FROM orders WHERE id = ?', []], ['SELECT id FROM orders WHERE id = :id', []],
    ['SELECT id FROM orders WHERE id = @id', []], ['SELECT id FROM orders WHERE id = $1', [7]],
    ['SELECT id FROM orders WHERE id = ?2', [7]], ['SELECT id FROM orders', [7]],
  ] as const) {
    const result = await runDbAssertions([check(sql, [...params], 0)], adapter);
    assert.match(result.message, /could not run/, sql);
  }
});

test('the SQLite adapter is read-only, creates no file and limits rows', async t => {
  const { file } = await database(t);
  const adapter = sqliteReadOnlyAdapter(file);
  await assert.rejects(adapter.query('DELETE FROM orders', []), /readonly/);
  const missing = await runDbAssertions([check('SELECT 1')], sqliteReadOnlyAdapter(file + '.missing'));
  assert.equal(missing.passed, false);
  assert.equal(existsSync(file + '.missing'), false);
  const endless = check('WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n');
  assert.equal((await runDbAssertions([endless], adapter)).message, 'Database check "orders" could not run.');
});

test('a write needs the disposable database confirmation and a writable adapter', async t => {
  const { db, file } = await database(t);
  const remove = { ...check('DELETE FROM orders WHERE id = ? RETURNING id', [7]) };
  const writable: DbAdapter = { query: async (sql, params) => db.prepare(sql).all(...params) };
  await assert.rejects(runDbAssertions([remove], writable), /read-only/);
  const confirmed = { confirmDisposableWrites: true };
  assert.equal((await runDbAssertions([remove], sqliteReadOnlyAdapter(file), confirmed)).passed, false);
  assert.equal((await runDbAssertions([remove], writable, confirmed)).passed, true);
  for (const sql of ['DELETE FROM orders; DROP TABLE orders', 'ATTACH ? AS other', 'COPY orders TO STDOUT'])
    await assert.rejects(runDbAssertions([check(sql)], untouched, confirmed), /dbAssertions\[0\]/, sql);
});

test('the PostgreSQL adapter reads in a read-only transaction and always disconnects', async () => {
  const log: unknown[] = [];
  let fail = false;
  const adapter = postgresReadOnlyAdapter(async () => ({
    async query(query) {
      log.push(query);
      if (fail && typeof query !== 'string') throw Object.assign(new Error('Private detail'), { code: '42703' });
      return { rows: [{ id: 7 }] };
    },
    async end() { log.push('end'); },
  }));
  const spec = check('SELECT id FROM orders WHERE id = $1', [7]);
  const steps = ['BEGIN TRANSACTION READ ONLY', { text: spec.sql, values: [7], queryMode: 'extended' }, 'end'];
  assert.equal((await runDbAssertions([spec], adapter)).passed, true);
  assert.deepEqual(log.splice(0), steps);
  fail = true;
  const failed = await runDbAssertions([spec], adapter);
  assert.equal(failed.message, 'Database check "orders" could not run (42703).');
  assert.deepEqual(log, steps);
});

test('cancelling disconnects a running PostgreSQL query', async () => {
  const controller = new AbortController();
  const stopped = Promise.withResolvers<{ rows: Record<string, unknown>[] }>();
  const adapter = postgresReadOnlyAdapter(async () => ({
    async query(query) {
      if (typeof query === 'string') return { rows: [] };
      queueMicrotask(() => controller.abort());
      return stopped.promise;
    },
    async end() { stopped.reject(new Error('Connection terminated')); },
  }));
  const specs = [check('SELECT 1'), check('SELECT 2')];
  const result = await runDbAssertions(specs, adapter, { signal: controller.signal });
  assert.equal(result.passed, false);
  assert.equal(result.checks.length, 1);
});

const createOrder: Scenario = {
  format: 'casewright-scenario/v1', kind: 'api',
  payload: { title: 'Create an order', url: 'https://example.org/orders', method: 'POST', status: 201 },
};

function run(
  runner: ScenarioRunner['run'], postDbAssertions: ScenarioRunOptions['postDbAssertions'],
  options: Partial<ScenarioRunOptions> = {},
) {
  const registry = new RunnerRegistry();
  registry.register({ kind: 'api', run: runner });
  return runScenario(createOrder, { registry, approvedDigest: scenarioDigest(createOrder), postDbAssertions, ...options });
}

test('an approved API scenario checks the rows that its request created', async t => {
  const { db, file } = await database(t);
  const server = createServer((_, response) => {
    // The unique item makes a repeated request a no-op.
    db.exec("INSERT OR IGNORE INTO orders VALUES (8, 1, 'desk', 'new')");
    response.writeHead(201).end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const request: ScenarioRunner['run'] = async (_, { signal }) => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (let i = 0; i < 2; i++) await (await fetch(url, { method: 'POST', signal })).text();
    return { passed: true, evidence: { status: 201 } };
  };
  const hook = (specs: DbAssertionSpec[]) =>
    ({ specs, approvedDigest: dbAssertionsDigest(specs), adapter: sqliteReadOnlyAdapter(file) });

  const created = await run(request, hook([check('SELECT id FROM orders WHERE item = ?', ['desk'])]));
  assert.equal(created.verdict, 'passed');
  assert.equal(created.evidence.status, 201);
  assert.equal((created.evidence.dbAssertions as { count: number }[])[0].count, 1);

  const wrong = await run(request, hook([check('SELECT id FROM orders WHERE item = ?', ['desk'], 2)]));
  assert.equal(wrong.verdict, 'failed');
  assert.equal(wrong.message, 'Database check "orders" failed at /count.');
  assert.equal(wrong.evidence.status, 201);
});

test('unapproved or invalid database checks stop the run before it starts', async () => {
  const never = async () => assert.fail('The runner must not start');
  const specs = [check('SELECT 1')];
  const approvedDigest = dbAssertionsDigest(specs);
  const adapter = untouched;
  await assert.rejects(run(never, { specs, approvedDigest: undefined, adapter }), /Review and approve/);
  await assert.rejects(run(never, { specs: [check('SELECT 2')], approvedDigest, adapter }), /changed after approval/);
  await assert.rejects(run(never, { specs: [check('DROP TABLE orders')], approvedDigest, adapter }), /read-only/);
});

test('database checks are skipped when the scenario itself fails', async () => {
  const specs = [check('SELECT 1')];
  const result = await run(async () => ({ passed: false, message: 'Received 500.' }),
    { specs, approvedDigest: dbAssertionsDigest(specs), adapter: untouched });
  assert.equal(result.message, 'Received 500.');
});

test('only the value true confirms writes', async () => {
  const specs = [check('DELETE FROM orders')];
  const approvedDigest = dbAssertionsDigest(specs, true);
  for (const value of ['false', 'true', 1, {}, null]) {
    const confirmDisposableWrites = value as unknown as boolean;
    await assert.rejects(runDbAssertions(specs, untouched, { confirmDisposableWrites }), /read-only/);
    await assert.rejects(run(async () => assert.fail('The runner must not start'),
      { specs, approvedDigest, adapter: untouched, confirmDisposableWrites }), /read-only/);
  }
});

test('stored object keys never reach the result or the saved evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'casewright-db-proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter: DbAdapter = { query: async () => [{ data: { 'customer-ada': { visits: 2 } } }] };
  const assertions: DbAssertionSpec['assertions'] = [
    { check: 'equals', path: '/rows/0/data', value: {} },
    { check: 'schema', path: '/rows/0/data', schema: { type: 'object', additionalProperties: false } },
    { check: 'schema', path: '', schema: { type: 'object', additionalProperties: { type: 'string' } } },
    { check: 'schema', path: '/rows/0/data', schema: { type: 'object', additionalProperties: { type: 'string' } } },
  ];
  const specs = [{ ...check('SELECT data FROM customers'), assertions }];
  const report = await runDbAssertions(specs, adapter);
  assert.deepEqual(report.checks[0].results.map(item => item.passed), [false, false, false, false]);
  const result = await run(async () => ({ passed: true }),
    { specs, approvedDigest: dbAssertionsDigest(specs), adapter }, { proofs: proofStore(dir) });
  assert.equal(result.verdict, 'failed');
  const saved = await readFile(join(dir, 'proof', result.proofId, 'verdict.json'), 'utf8');
  assert.match(saved, /dbAssertions/);
  for (const output of [JSON.stringify(report), JSON.stringify(result), saved])
    assert.ok(!output.includes('customer-ada'));
});

// Blocks the event loop, so the deadline timer cannot fire.
function block(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('no database query starts after the deadline', async () => {
  const specs = [check('SELECT 1'), check('SELECT 2')];
  const approvedDigest = dbAssertionsDigest(specs);
  const late = await run(async () => {
    block(300);
    return { passed: true };
  }, { specs, approvedDigest, adapter: untouched }, { timeoutMs: 200 });
  assert.equal(late.cause, 'timed out');
  assert.deepEqual(late.evidence.dbAssertions, []);

  const queries: string[] = [];
  const adapter: DbAdapter = { query: async sql => {
    queries.push(sql);
    block(300);
    return [{ id: 1 }];
  } };
  const slow = await run(async () => ({ passed: true }), { specs, approvedDigest, adapter }, { timeoutMs: 200 });
  assert.equal(slow.cause, 'timed out');
  assert.deepEqual(queries, ['SELECT 1']);
});

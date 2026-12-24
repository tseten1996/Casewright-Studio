import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { runEval } from '../src/eval.js';
import { flipRate, rate } from '../src/memory-reader.js';
import type { Plan, PlanLocator } from '../src/plan.js';
import { knowledgePlan, openProjects } from '../src/projects.js';

const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const saved: PlanLocator = { by: 'text', name: 'Saved' };
const start = 'http://127.0.0.1:4321/items';
const orders: Plan = { title: 'Orders', url: start, steps: [
  { action: 'fill', locator: { by: 'label', name: 'Item' }, value: 'Pear' },
  { action: 'click', locator: save },
  { action: 'visible', locator: saved },
] };
const unavailable = 'Test memory unavailable. Open Studio to prepare saved data, then try again.';

const digest = (plan: Plan) => createHash('sha256').update(JSON.stringify(knowledgePlan(plan))).digest('hex');

async function workspace(t: TestContext) {
  // Any request from the MCP process would reach this server instead of Studio.
  const requests: string[] = [];
  const studio = createServer((req, res) => {
    requests.push(req.url);
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await once(studio, 'listening');
  const folder = mkdtempSync(join(tmpdir(), 'casewright-mcp-memory-'));
  const file = join(folder, 'projects.sqlite');
  const client = new Client({ name: 'test', version: '1.0' });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => studio.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'],
    env: {
      PORT: String((studio.address() as AddressInfo).port), CASEWRIGHT_DB: file,
      CASEWRIGHT_GITHUB_TOKEN: 'synthetic-marker',
    },
  }));

  async function seed(write: (store: ReturnType<typeof openProjects>) => Promise<void> | void) {
    const store = openProjects(file);
    try {
      await write(store);
      await store.graph.sync();
    } finally {
      store.close();
    }
  }
  function sql(statements: string) {
    const db = new DatabaseSync(file);
    db.exec(statements);
    db.close();
  }
  const state = () => ({ files: readdirSync(folder), bytes: readFileSync(file), modified: statSync(file, { bigint: true }).mtimeNs });
  // Every call must leave the database, its folder and the network alone.
  async function call(name: string, args: object) {
    const before = state();
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    assert.deepEqual(state(), before);
    assert.deepEqual(requests, []);
    return result;
  }
  async function read(name: string, args: object) {
    const { isError, content, structuredContent } = await call(name, args);
    assert.ok(!isError, JSON.stringify(content));
    const [block] = content;
    assert.ok(block.type === 'text');
    const { notice, ...data } = JSON.parse(block.text);
    assert.deepEqual(structuredContent, { notice, ...data });
    assert.match(notice, /retained rows only/);
    assert.match(notice, /grants no approval/);
    assert.match(notice, /untrusted/);
    return data;
  }
  async function rejects(name: string, args: object, text?: string) {
    const { isError, content } = await call(name, args);
    assert.equal(isError, true, JSON.stringify(args));
    if (text) assert.deepEqual(content, [{ type: 'text', text }]);
    return JSON.stringify(content);
  }
  return { client, folder, file, requests, seed, sql, call, read, rejects };
}

type Store = ReturnType<typeof openProjects>;

async function evaluate(store: Store, outcomes: boolean[], { plan = orders, target = 'local', faulty = false, cancelled = false } = {}) {
  const controller = new AbortController();
  const report = await runEval(outcomes.length, async attempt => {
    if (cancelled) controller.abort();
    return { passed: outcomes[attempt - 1] };
  }, controller.signal);
  store.metrics.recordEval(report, { target, faulty, planDigest: digest(plan) });
}

function fail(store: Store, kind: 'demo' | 'local', failedStep?: number, cause?: string, plan = orders) {
  store.metrics.recordRun({ passed: false, failedStep, cause }, { kind, browser: 'chromium', planDigest: digest(plan) });
}

test('a rate keeps its numerator and denominator and has no value without observations', () => {
  assert.deepEqual(rate(1, 4), { numerator: 1, denominator: 4, value: 0.25 });
  assert.deepEqual(rate(0, 0), { numerator: 0, denominator: 0, value: null });
});

for (const [passes, failures, flips, expected] of [
  [0, 0, 0, { numerator: 0, denominator: 0, value: null }],
  [1, 0, 0, { numerator: 0, denominator: 0, value: null }],
  [2, 0, 0, { numerator: 0, denominator: 1, value: 0 }],
  [1, 1, 1, { numerator: 1, denominator: 1, value: 1 }],
  [3, 2, 3, { numerator: 3, denominator: 4, value: 0.75 }],
] as const) {
  test(`${flips} flips in ${passes + failures} observations`, () =>
    assert.deepEqual(flipRate({ passes, failures, flips }), expected));
}

test('test_memory separates pass@k by target and k, and leaves out faulty and cancelled evaluations', async t => {
  const { seed, read } = await workspace(t);
  let ref: object, empty: object;
  await seed(async store => {
    ref = { source: 'knowledge', ...store.saveKnowledge(orders) };
    const other = { ...orders, title: 'Other' };
    empty = { source: 'project', id: store.request('save', { plan: other, requirement: '', notes: '' }).id, version: 1 };
    await evaluate(store, [true, false]);
    await evaluate(store, [false, false]);
    await evaluate(store, [true, true]);
    await evaluate(store, [true, false, true]);
    await evaluate(store, [false, true], { target: 'demo' });
    await evaluate(store, [true, true], { target: 'demo', faulty: true });
    await evaluate(store, [true, true], { cancelled: true });
    await evaluate(store, [true, true], { plan: { ...orders, title: 'Unsaved' } });
  });
  assert.deepEqual(await read('test_memory', ref), {
    evaluations: [
      { target: 'demo', k: 2, passAtK: { numerator: 1, denominator: 1, value: 1 }, flaky: { numerator: 1, denominator: 1, value: 1 } },
      { target: 'local', k: 2, passAtK: { numerator: 2, denominator: 3, value: 2 / 3 }, flaky: { numerator: 1, denominator: 3, value: 1 / 3 } },
      { target: 'local', k: 3, passAtK: { numerator: 1, denominator: 1, value: 1 }, flaky: { numerator: 1, denominator: 1, value: 1 } },
    ],
    failures: [], truncated: false,
  });
  assert.deepEqual(await read('test_memory', empty), { evaluations: [], failures: [], truncated: false });
});

test('test_memory clusters failures by kind, cause and step and labels demo runs', async t => {
  const { seed, read } = await workspace(t);
  let ref: object;
  await seed(store => {
    ref = { source: 'knowledge', ...store.saveKnowledge(orders) };
    for (let run = 0; run < 3; run++) fail(store, 'demo', 2, 'timed out');
    for (let run = 0; run < 2; run++) fail(store, 'local', 2, 'timed out');
    fail(store, 'local');
    fail(store, 'local', 2, 'timed out', { ...orders, title: 'Unsaved' });
    store.metrics.recordRun({ passed: true }, { kind: 'local', browser: 'chromium', planDigest: digest(orders) });
  });
  assert.deepEqual((await read('test_memory', ref)).failures, [
    { kind: 'demo', cause: 'timed out', failedStep: 2, count: 3, mayIncludeFaultyBuilds: true },
    { kind: 'local', cause: 'timed out', failedStep: 2, count: 2, mayIncludeFaultyBuilds: false },
    { kind: 'local', count: 1, mayIncludeFaultyBuilds: false },
  ]);
});

test('test_memory omits failures past the last step of the plan', async t => {
  const { seed, read } = await workspace(t);
  const short: Plan = { ...orders, steps: [{ action: 'visible', locator: saved }] };
  let ref: object;
  await seed(store => {
    ref = { source: 'knowledge', ...store.saveKnowledge(short) };
    for (const step of [1, 2, 999, undefined]) fail(store, 'local', step, 'timed out', short);
  });
  assert.deepEqual((await read('test_memory', ref)).failures.toSorted((a, b) => (a.failedStep ?? 0) - (b.failedStep ?? 0)), [
    { kind: 'local', cause: 'timed out', count: 1, mayIncludeFaultyBuilds: false },
    { kind: 'local', cause: 'timed out', failedStep: 1, count: 1, mayIncludeFaultyBuilds: false },
  ]);
});

test('test_memory returns at most 20 clusters and says when more exist', async t => {
  const { seed, read } = await workspace(t);
  const long: Plan = { ...orders, steps: Array.from({ length: 21 }, () => ({ action: 'visible', locator: saved })) };
  let ref: object;
  await seed(store => {
    ref = { source: 'knowledge', ...store.saveKnowledge(long) };
    for (let step = 1; step <= 20; step++) fail(store, 'local', step, 'timed out', long);
  });
  let result = await read('test_memory', ref);
  assert.deepEqual([result.failures.length, result.truncated], [20, false]);
  await seed(store => fail(store, 'local', 21, 'timed out', long));
  result = await read('test_memory', ref);
  assert.deepEqual([result.failures.length, result.truncated], [20, true]);
});

test('test_memory rejects invalid references and unknown or outdated workflows', async t => {
  const { seed, rejects } = await workspace(t);
  let ref: { id: string, version: number };
  await seed(store => {
    ref = store.saveKnowledge(orders);
    store.saveKnowledge({ ...orders, title: 'Updated' }, ref.id);
  });
  const source = 'knowledge';
  for (const args of [{}, { source, id: 'x', version: 1 }, { source, ...ref, version: 0 },
    { source: 'inbox', ...ref }, { source, ...ref, limit: 5 }]) await rejects('test_memory', args);
  for (const args of [{ source, ...ref }, { source: 'project', ...ref }, { source, id: crypto.randomUUID(), version: 1 }])
    await rejects('test_memory', args, 'Saved workflow unavailable. List workflows again.');
});

const invalidQuery = 'Invalid route or locator. Use a saved route or locator without query strings or secrets.';
const outcomes = (store: Store, route: string, locator: PlanLocator, results: boolean[]) =>
  results.reduce((done, passed) => done.then(() => store.memory.recordOutcomes({ route, outcomes: [{ locator, passed }] })), Promise.resolve());

test('locator_health returns exact counts and flip rates, most recently updated first', async t => {
  const { seed, read } = await workspace(t);
  await seed(() => {});
  assert.deepEqual(await read('locator_health', {}), { locators: [], truncated: false });
  await seed(async store => {
    await outcomes(store, start, save, [true, false, true, true, false]);
    await outcomes(store, start, saved, [true]);
    await outcomes(store, '/demo', save, [false, false]);
  });
  const rows = [
    { route: '/demo', locator: save, passes: 0, failures: 2, flips: 0, flipRate: { numerator: 0, denominator: 1, value: 0 } },
    { route: start, locator: saved, passes: 1, failures: 0, flips: 0, flipRate: { numerator: 0, denominator: 0, value: null } },
    { route: start, locator: save, passes: 3, failures: 2, flips: 3, flipRate: { numerator: 3, denominator: 4, value: 0.75 } },
  ];
  assert.deepEqual(await read('locator_health', {}), { locators: rows, truncated: false });
  assert.deepEqual(await read('locator_health', { route: start }), { locators: rows.slice(1), truncated: false });
  assert.deepEqual(await read('locator_health', { limit: 3 }), { locators: rows, truncated: false });
  assert.deepEqual(await read('locator_health', { limit: 2 }), { locators: rows.slice(0, 2), truncated: true });
});

test('locator_health defaults to 20 rows and allows at most 50', async t => {
  const { seed, read, rejects } = await workspace(t);
  await seed(store => store.memory.recordOutcomes({ route: start, outcomes: Array.from({ length: 51 }, (_, index) =>
    ({ locator: { by: 'text', name: 'Row ' + index } as const, passed: true })) }));
  for (const [args, rows] of [[{}, 20], [{ limit: 1 }, 1], [{ limit: 50 }, 50]] as const) {
    const { locators, truncated } = await read('locator_health', args);
    assert.deepEqual([locators.length, truncated], [rows, true]);
  }
  for (const args of [{ limit: 51 }, { limit: 0 }, { limit: 1.5 }, { limit: '5' }, { locators: [] }, { route: 3 }])
    await rejects('locator_health', args);
  for (const route of ['/items', start + '?q=1', 'http://127.0.0.1:4321/token/abc12345'])
    await rejects('locator_health', { route }, invalidQuery);
});

test('impact_graph returns workflows, steps, failure counts and issue references', async t => {
  const { seed, read } = await workspace(t);
  const stock: Plan = { ...orders, title: 'Stock', url: 'http://127.0.0.1:4321/stock',
    steps: [{ action: 'click', locator: save }, { action: 'url', path: '/items' }] };
  let project: string, knowledge: object;
  await seed(store => {
    project = store.request('save', { plan: orders, requirement: 'Private', notes: 'Private' }, 'Draft',
      { repo: 'example/shop', number: 7, title: 'Private title' }).id;
    knowledge = store.saveKnowledge(stock);
    fail(store, 'local', 2, 'timed out');
    fail(store, 'demo', 2, 'target not found');
    fail(store, 'demo', 2, 'target not found');
    fail(store, 'demo', 3, 'target not found');
  });
  const byLocator = await read('impact_graph', { locator: save });
  assert.deepEqual(byLocator, { truncated: false, workflows: [
    { source: 'knowledge', ...knowledge, steps: [1], failures: [], truncated: false },
    { source: 'project', id: project, version: 1, steps: [2], failures: [
      { kind: 'demo', cause: 'target not found', failedStep: 2, count: 2, mayIncludeFaultyBuilds: true },
      { kind: 'local', cause: 'timed out', failedStep: 2, count: 1, mayIncludeFaultyBuilds: false },
    ], truncated: false, issue: { repo: 'example/shop', number: 7 } },
  ] });
  const byRoute = await read('impact_graph', { route: '/items' });
  assert.deepEqual(byRoute.workflows.map(({ id, steps }) => [id, steps]),
    [[byLocator.workflows[0].id, [2]], [project, [0]]]);
  assert.deepEqual(await read('impact_graph', { route: '/other' }), { workflows: [], truncated: false });
});

test('impact_graph returns at most 20 workflows and says when more exist', async t => {
  const { seed, read } = await workspace(t);
  await seed(store => { for (let index = 0; index < 20; index++) store.saveKnowledge(orders); });
  let { workflows, truncated } = await read('impact_graph', { locator: save });
  assert.deepEqual([workflows.length, truncated], [20, false]);
  await seed(store => { store.saveKnowledge(orders); });
  ({ workflows, truncated } = await read('impact_graph', { locator: save }));
  assert.deepEqual([workflows.length, truncated], [20, true]);
});

test('impact_graph needs exactly one valid route or locator', async t => {
  const { seed, rejects } = await workspace(t);
  await seed(() => {});
  for (const args of [{}, { route: '/items', locator: save }, { route: '/items', limit: 5 }, { route: 3 },
    { locator: { ...save, private: true } }, { locator: { by: 'css', name: 'Save' } }]) await rejects('impact_graph', args);
  for (const args of [{ route: '/items?q=1' }, { route: '/token/abc12345' }, { locator: { by: 'text', name: 'token=abc12345' } },
    { locator: { by: 'role', role: 'private', name: 'Save' } }]) await rejects('impact_graph', args, invalidQuery);
});

const calls = [
  ['test_memory', { source: 'knowledge', id: crypto.randomUUID(), version: 1 }],
  ['locator_health', {}],
  ['impact_graph', { route: '/items' }],
] as const;

test('a missing database is not created', async t => {
  const { client, folder } = await workspace(t);
  for (const [name, args] of calls) {
    const { isError, content } = await client.callTool({ name, arguments: args });
    assert.equal(isError, true);
    assert.deepEqual(content, [{ type: 'text', text: unavailable }]);
    assert.deepEqual(readdirSync(folder), []);
  }
});

for (const [name, change] of [
  ['without memory tables', 'DROP TABLE locator_memory; DROP TABLE approved_repairs'],
  ['without graph tables', 'DROP TABLE graph_references; DROP TABLE graph_workflows'],
  ['without metrics tables', 'DROP TABLE eval_runs; DROP TABLE run_events'],
  ['with a newer schema', 'PRAGMA user_version = 2'],
  // Even a read-only connection to a WAL database leaves files beside it.
  ['in WAL mode', 'PRAGMA journal_mode = WAL'],
]) {
  test(`a database ${name} is unavailable and is not migrated`, async t => {
    const { seed, sql, rejects } = await workspace(t);
    await seed(store => { store.saveKnowledge(orders); });
    sql(change);
    for (const [tool, args] of calls) await rejects(tool, args, unavailable);
  });
}

test('evaluations with fields that contradict each other do not change any rate', async t => {
  const { seed, sql, read } = await workspace(t);
  let ref: object;
  await seed(async store => {
    ref = { source: 'knowledge', ...store.saveKnowledge(orders) };
    await evaluate(store, [false, false]);
    for (let index = 0; index < 6; index++) await evaluate(store, [true, true]);
  });
  sql(`UPDATE eval_runs SET all_passed = 0 WHERE id = 2;
    UPDATE eval_runs SET pass_rate = 0 WHERE id = 3;
    UPDATE eval_runs SET causes = '{"unknown":1}' WHERE id = 4;
    UPDATE eval_runs SET pass_at_k = 0 WHERE id = 5;
    UPDATE eval_runs SET flaky = 1 WHERE id = 6;
    UPDATE eval_runs SET passes = 1 WHERE id = 7;`);
  const none = { numerator: 0, denominator: 1, value: 0 };
  assert.deepEqual((await read('test_memory', ref)).evaluations, [{ target: 'local', k: 2, passAtK: none, flaky: none }]);
});

test('tampered and sensitive rows are omitted without hiding healthy rows', async t => {
  const { seed, sql, read, rejects } = await workspace(t);
  const other = { ...orders, title: 'Other' };
  let healthy: { id: string, version: number }, unsafe: { id: string, version: number };
  await seed(async store => {
    healthy = store.saveKnowledge(orders, undefined, undefined, { repo: 'example/shop-synthetic-marker', number: 7 });
    unsafe = store.saveKnowledge(other);
    for (let index = 0; index < 5; index++) await evaluate(store, [true, false]);
    for (let index = 0; index < 4; index++) fail(store, 'local', 2, 'timed out');
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five', 'Six'])
      await outcomes(store, start, { by: 'text', name }, [true, false]);
  });
  const secret = JSON.stringify({ by: 'text', name: 'token=abc12345' });
  const key = createHash('sha256').update(secret).digest('hex');
  sql(`UPDATE knowledge SET content = json_set(content, '$.plan.steps[0].value', 'password=leaked') WHERE id = '${unsafe.id}';
    UPDATE eval_runs SET causes = '{"leaked":1}' WHERE id = 1;
    UPDATE eval_runs SET target = 'leaked' WHERE id = 2;
    UPDATE eval_runs SET pass_at_k = 0 WHERE id = 3;
    UPDATE eval_runs SET passes = 9223372036854775807 WHERE id = 4;
    UPDATE run_events SET cause = 'leaked' WHERE id = 1;
    UPDATE run_events SET failed_step = 9223372036854775807 WHERE id = 2;
    UPDATE run_events SET browser = 'leaked' WHERE id = 3;
    UPDATE locator_memory SET locator = 'leaked' WHERE locator LIKE '%One%';
    UPDATE locator_memory SET locator = '${secret}', locator_key = '${key}' WHERE locator LIKE '%Two%';
    UPDATE locator_memory SET route = 'http://127.0.0.1:4321/token/leaked123' WHERE locator LIKE '%Three%';
    UPDATE locator_memory SET flips = 9 WHERE locator LIKE '%Four%';
    UPDATE locator_memory SET passes = 9007199254740991, failures = 9007199254740991 WHERE locator LIKE '%Five%';`);

  const results = [
    await read('test_memory', { source: 'knowledge', ...healthy }),
    await read('locator_health', {}),
    await read('impact_graph', { locator: save }),
  ];
  const failures = [{ kind: 'local', cause: 'timed out', failedStep: 2, count: 1, mayIncludeFaultyBuilds: false }];
  const one = { numerator: 1, denominator: 1, value: 1 };
  assert.deepEqual(results[0], { evaluations: [{ target: 'local', k: 2, passAtK: one, flaky: one }], failures, truncated: false });
  assert.deepEqual(results[1].locators.find(({ locator }) => locator.name === 'Six'),
    { route: start, locator: { by: 'text', name: 'Six' }, passes: 1, failures: 1, flips: 1, flipRate: one });
  assert.ok(results[1].locators.every(({ locator }) => ['Five', 'Six'].includes(locator.name)));
  assert.deepEqual(results[2], { workflows: [
    { source: 'knowledge', ...healthy, steps: [2], failures, truncated: false },
  ], truncated: false });
  const refused = await rejects('test_memory', { source: 'knowledge', ...unsafe }, 'Saved workflow unavailable. List workflows again.');
  assert.doesNotMatch(JSON.stringify(results) + refused, /leaked|token=|abc12345|synthetic-marker|Pear/);
});

test('a stored id outside the UUID versions does not hide other workflows', async t => {
  const { seed, sql, read } = await workspace(t);
  const odd = '00000000-0000-9000-0000-000000000001';
  let healthy: string;
  await seed(store => { healthy = store.saveKnowledge(orders).id; });
  sql(`INSERT INTO knowledge SELECT '${odd}', version, title, content FROM knowledge`);
  await seed(() => {});
  const { workflows } = await read('impact_graph', { locator: save });
  assert.deepEqual(workflows.map(({ id }) => id).sort(), [healthy, odd].sort());
});

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { locatorKey, routeKey, runOutcomes, type MemoryStore } from '../src/memory-store.js';
import type { PlanLocator, Step } from '../src/plan.js';
import { openProjects } from '../src/projects.js';

const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const store: PlanLocator = { by: 'role', role: 'button', name: 'Store' };
const item: PlanLocator = { by: 'label', name: 'Item' };

const steps: Step[] = [
  { action: 'fill', locator: item, value: 'Pear' },
  { action: 'click', locator: save },
  { action: 'visible', locator: { by: 'text', name: 'Saved' } },
];
const pass = (locator: PlanLocator) => ({ locator, passed: true });
const miss = (locator: PlanLocator) => ({ locator, passed: false });

for (const [cause, expected] of [
  ['target not found', [pass(item), miss(save)]],
  ['target not unique', [pass(item), miss(save)]],
  ['assertion did not match', [pass(item)]],
  ['timed out', [pass(item)]],
  ['blocked network request', [pass(item)]],
  ['unknown', [pass(item)]],
  [undefined, [pass(item)]],
] as const) {
  test('a step that fails with ' + cause + ' records only what the run proved', () => {
    assert.deepEqual(runOutcomes(steps, { passed: false, failedStep: 2, cause }), expected);
  });
}

const repeated: Step[] = [
  { action: 'click', locator: save },
  { action: 'visible', locator: save },
];
const absent: Step[] = [
  { action: 'hidden', locator: item },
  { action: 'count', locator: save, value: '0' },
  { action: 'notCount', locator: store, value: '2' },
];
const missing = { passed: false, cause: 'target not found' };

for (const [name, input, result, expected] of [
  ['a passing run counts each locator once', repeated, { passed: true }, [pass(save)]],
  ['a repeated locator fails if any of its steps failed', repeated, { ...missing, failedStep: 2 }, [miss(save)]],
  ['checks that can pass without an element are ignored', absent, { passed: true }, []],
  ['an ignored check records no failure', absent, { ...missing, failedStep: 3 }, []],
  ['steps without a locator are ignored', [{ action: 'url', path: '/saved' }], { passed: true }, []],
  ['a failure without a step records nothing', steps, missing, []],
  ['a failure before the first step records nothing', steps, { ...missing, failedStep: 0 }, []],
  ['a failure past the last step records nothing', steps, { ...missing, failedStep: 4 }, []],
  ['a fractional step records nothing', steps, { ...missing, failedStep: 1.5 }, []],
] as [string, Step[], Parameters<typeof runOutcomes>[1], unknown[]][]) {
  test(name, () => assert.deepEqual(runOutcomes(input, result), expected));
}

test('locator keys ignore field order and separate every targeting field', () => {
  assert.equal(locatorKey({ name: 'Save', role: 'button', by: 'role' }), locatorKey(save));
  assert.match(locatorKey(save), /^[a-f0-9]{64}$/);
  const scoped: PlanLocator = { ...save, container: { role: 'row', hasText: 'Pear' } };
  assert.equal(new Set([save, store, scoped, { ...save, position: 1 }].map(locatorKey)).size, 4);
});

test('a route key is the start URL and rejects possible secrets', () => {
  for (const url of ['/demo', 'http://127.0.0.1:4321/items']) assert.equal(routeKey(url), url);
  for (const url of [
    '/other', 'http://127.0.0.1:4321/items?q=1', 'http://user:pass@127.0.0.1:4321/',
    'http://127.0.0.1:4321/token/abc12345', 'http://127.0.0.1:4321/sk-abcdefghijklmnop',
  ]) assert.throws(() => routeKey(url), url);
});

const route = 'http://127.0.0.1:4321/items';

function memory(t: TestContext) {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  return projects.memory;
}

function databaseFile(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-memory-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'projects.sqlite');
}

function edit(file: string, sql: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function record(store: MemoryStore, locator: PlanLocator, ...results: boolean[]) {
  for (const passed of results) await store.recordOutcomes({ route, outcomes: [{ locator, passed }] });
}

test('pass, fail, pass keeps exact counts and the approved repair after reopening', async t => {
  const file = databaseFile(t);
  const first = openProjects(file);
  await record(first.memory, save, true, false, true);
  await first.memory.recordApprovedRepair({ route, before: save, after: store });
  await first.memory.recordApprovedRepair({ route, before: save, after: store });
  first.close();

  const { memory, close } = openProjects(file);
  t.after(close);
  const [{ updated, ...health }, ...others] = await memory.locatorHealth({ route });
  assert.deepEqual(others, []);
  assert.deepEqual(health, { route, locator: save, passes: 2, failures: 1, flips: 2, lastPassed: true });
  assert.equal(new Date(updated).toISOString(), updated);
  const [{ approved, ...repair }] = await memory.approvedRepairs({ route, before: save });
  assert.deepEqual(repair, { route, before: save, after: store, approvals: 2 });
  assert.equal(new Date(approved).toISOString(), approved);
});

test('routes keep separate counts and queries filter by route, locator and limit', async t => {
  const store = memory(t);
  await store.recordOutcomes({ route: '/demo', outcomes: [pass(save)] });
  await store.recordOutcomes({ route, outcomes: [miss(save), pass(item)] });
  const counts = async (query: Parameters<MemoryStore['locatorHealth']>[0]) =>
    (await store.locatorHealth(query)).map(row => [row.route, row.locator.name, row.passes, row.failures]);
  assert.deepEqual(await counts({}), [[route, 'Item', 1, 0], [route, 'Save', 0, 1], ['/demo', 'Save', 1, 0]]);
  assert.deepEqual(await counts({ route: '/demo' }), [['/demo', 'Save', 1, 0]]);
  assert.deepEqual(await counts({ locators: [save] }), [[route, 'Save', 0, 1], ['/demo', 'Save', 1, 0]]);
  assert.deepEqual(await counts({ locators: [] }), []);
  assert.deepEqual(await counts({ limit: 1 }), [[route, 'Item', 1, 0]]);
  await assert.rejects(store.locatorHealth({ limit: 0 }));
});

for (const results of [[true, true], [true, false], [false, true]]) {
  test(`one run counts a locator once when its outcomes are ${results.join(' then ')}`, async t => {
    const store = memory(t);
    const reordered: PlanLocator = { name: 'Save', role: 'button', by: 'role' };
    await store.recordOutcomes({ route, outcomes: [
      { locator: save, passed: results[0] }, { locator: reordered, passed: results[1] },
    ] });
    const [{ passes, failures, flips }] = await store.locatorHealth({});
    const passed = !results.includes(false);
    assert.deepEqual({ passes, failures, flips }, { passes: Number(passed), failures: Number(!passed), flips: 0 });
  });
}

test('approved repairs match the route and the original locator', async t => {
  const store = memory(t);
  await store.recordApprovedRepair({ route, before: save, after: item });
  for (const query of [{ route: '/demo', before: save }, { route, before: item }])
    assert.deepEqual(await store.approvedRepairs(query), []);
  assert.equal((await store.approvedRepairs({ route, before: save })).length, 1);
});

test('possible secrets are rejected before anything is written', async t => {
  const store = memory(t);
  const unsafe: PlanLocator[] = [
    { by: 'text', name: 'token=abc12345' },
    { by: 'text', name: 'person@example.com' },
    { by: 'text', name: '[REDACTED]' },
    { by: 'role', role: 'button', name: 'Save', container: { role: 'row', hasText: 'password: abc12345' } },
  ];
  for (const locator of unsafe) {
    await assert.rejects(store.recordOutcomes({ route, outcomes: [pass(save), pass(locator)] }));
    await assert.rejects(store.recordApprovedRepair({ route, before: locator, after: save }));
    await assert.rejects(store.recordApprovedRepair({ route, before: save, after: locator }));
  }
  const unsafeRoute = 'http://127.0.0.1:4321/token/abc12345';
  await assert.rejects(store.recordOutcomes({ route: unsafeRoute, outcomes: [pass(save)] }));
  await assert.rejects(store.recordApprovedRepair({ route: unsafeRoute, before: save, after: item }));
  assert.deepEqual(await store.locatorHealth({}), []);
  assert.deepEqual(await store.approvedRepairs({ route, before: save }), []);
});

for (const [column, value] of [
  ['route', "'http://127.0.0.1:4321/token/abc12345'"],
  ['locator_key', "'bad'"],
  ['locator', "'invalid'"],
  ['locator', `'{"by":"text","name":"token=abc12345"}'`],
  ['locator', `'{"by":"text","name":"Swapped"}'`],
  ['passes', '-1'],
  ['failures', '9223372036854775807'],
  ['flips', '9'],
  ['last_passed', '2'],
  ['last_passed', '0'],
  ['updated', "'private'"],
]) {
  test(`a locator row with ${column} set to ${value} is omitted without using up the limit`, async t => {
    const file = databaseFile(t);
    const { memory, close } = openProjects(file);
    t.after(close);
    await record(memory, item, true);
    await record(memory, save, true);
    edit(file, `UPDATE locator_memory SET ${column} = ${value} WHERE id = 2`);
    assert.deepEqual((await memory.locatorHealth({ limit: 1 })).map(row => row.locator), [item]);
  });
}

for (const [passes, failures, flips, lastPassed] of [
  [2, 0, 1, 1], [0, 2, 1, 0], [1, 1, 0, 1], [3, 1, 3, 1], [1, 3, 3, 0], [2, 1, 2, 0], [1, 2, 2, 1],
]) {
  const counts = `passes = ${passes}, failures = ${failures}, flips = ${flips}, last_passed = ${lastPassed}`;
  test(`an impossible history (${counts}) is omitted and starts over on the next result`, async t => {
    const file = databaseFile(t);
    const { memory, close } = openProjects(file);
    t.after(close);
    await record(memory, item, true);
    await record(memory, save, true);
    edit(file, `UPDATE locator_memory SET ${counts} WHERE id = 2`);
    assert.deepEqual((await memory.locatorHealth({ limit: 1 })).map(row => row.locator), [item]);
    await record(memory, save, true);
    const [health] = await memory.locatorHealth({ locators: [save] });
    assert.deepEqual([health.passes, health.failures, health.flips], [1, 0, 0]);
  });
}

test('every sequence of results stays readable with exact counts', async t => {
  const store = memory(t);
  for (let bits = 0; bits < 32; bits++) {
    const results = Array.from({ length: 5 }, (_, index) => Boolean(bits >> index & 1));
    const locator: PlanLocator = { by: 'text', name: 'Sequence ' + bits };
    await record(store, locator, ...results);
    const [{ passes, failures, flips, lastPassed }] = await store.locatorHealth({ locators: [locator] });
    assert.deepEqual([passes, failures, flips, lastPassed], [
      results.filter(Boolean).length, results.filter(passed => !passed).length,
      results.filter((passed, index) => index > 0 && passed !== results[index - 1]).length, results[4],
    ]);
  }
});

for (const [column, value] of [
  ['after_locator', "'invalid'"],
  ['after_locator', `'{"by":"text","name":"token=abc12345"}'`],
  ['after_locator', `'{"by":"text","name":"Swapped"}'`],
  ['before_locator', `'{"by":"text","name":"Swapped"}'`],
  ['approvals', '0'],
  ['approvals', '9223372036854775807'],
  ['approved', "'private'"],
]) {
  test(`a repair row with ${column} set to ${value} is omitted`, async t => {
    const file = databaseFile(t);
    const { memory, close } = openProjects(file);
    t.after(close);
    await memory.recordApprovedRepair({ route, before: save, after: item });
    await memory.recordApprovedRepair({ route, before: save, after: store });
    edit(file, `UPDATE approved_repairs SET ${column} = ${value} WHERE id = 2`);
    assert.deepEqual((await memory.approvedRepairs({ route, before: save })).map(row => row.after), [item]);
  });
}

test('retention removes the least recently updated locators and repairs', async t => {
  const store = memory(t);
  const named = (index: number): PlanLocator => ({ by: 'text', name: 'Row ' + index });
  const range = (length: number) => Array.from({ length }, (_, index) => index);
  await store.recordOutcomes({ route, outcomes: range(5000).map(index => pass(named(index))) });
  await store.recordOutcomes({ route, outcomes: [pass(named(0)), pass(named(5000))] });
  const names = (await store.locatorHealth({ limit: 6000 })).map(row => row.locator.name);
  assert.equal(names.length, 5000);
  assert.ok(names.includes('Row 0'));
  assert.ok(!names.includes('Row 1'));

  for (const index of range(1000)) await store.recordApprovedRepair({ route, before: save, after: named(index) });
  for (const index of [0, 1000]) await store.recordApprovedRepair({ route, before: save, after: named(index) });
  const repairs = (await store.approvedRepairs({ route, before: save })).map(row => row.after.name);
  assert.equal(repairs.length, 1000);
  assert.ok(repairs.includes('Row 0'));
  assert.ok(!repairs.includes('Row 1'));
});

test('a database from before memory opens with its projects intact and private', async t => {
  const file = databaseFile(t);
  const before = openProjects(file);
  const plan = { title: 'Items', url: route, steps };
  const { id } = before.request('save', { plan, requirement: '', notes: '' });
  before.close();
  edit(file, 'DROP TABLE locator_memory; DROP TABLE approved_repairs');
  chmodSync(file, 0o644);

  const { memory, request, close } = openProjects(file);
  t.after(close);
  assert.deepEqual(request('read', { id, revision: 1 }).plan, plan);
  await record(memory, save, true);
  assert.equal((await memory.locatorHealth({})).length, 1);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
});

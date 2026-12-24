import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { Plan, PlanLocator } from '../src/plan.js';
import { knowledgePlan, openProjects } from '../src/projects.js';
import { makeServer } from '../src/server.js';

const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const item: PlanLocator = { by: 'label', name: 'Item' };
const saved: PlanLocator = { by: 'text', name: 'Saved' };
const start = 'http://127.0.0.1:4321/items';

const orders: Plan = { title: 'Orders', url: start, steps: [
  { action: 'fill', locator: item, value: 'Pear' },
  { action: 'click', locator: save },
  { action: 'click', locator: save },
  { action: 'visible', locator: saved },
] };
const stock: Plan = { title: 'Stock', url: 'http://127.0.0.1:4321/stock', steps: [
  { action: 'click', locator: save },
  { action: 'url', path: '/items' },
] };

function workspace(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-graph-'));
  const file = join(folder, 'projects.sqlite');
  const store = openProjects(file);
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  function saveProject(plan: Plan, ref?: { id: string, base: number }, issue?: object) {
    return store.request('save', { plan, requirement: '', notes: '', ...ref }, 'Draft', issue);
  }
  function fail(plan: Plan, kind: 'demo' | 'local', failedStep?: number, cause?: string) {
    const planDigest = createHash('sha256').update(JSON.stringify(knowledgePlan(plan))).digest('hex');
    store.metrics.recordRun({ passed: false, failedStep, cause }, { kind, browser: 'chromium', planDigest });
  }
  // Find workflows by ID so expectations do not depend on random IDs.
  async function impact(query: Parameters<typeof store.graph.impact>[0]) {
    const results = await store.graph.impact(query);
    assert.equal(new Set(results.map(({ source, id }) => source + id)).size, results.length);
    return new Map(results.map(result => [result.id, result]));
  }
  const steps = async (query: Parameters<typeof store.graph.impact>[0]) =>
    new Map(Array.from(await impact(query), ([id, result]) => [id, result.steps]));
  return { file, store, graph: store.graph, db, saveProject, fail, impact, steps };
}

test('a shared locator returns both workflows with exact failures and the linked issue', async t => {
  const { store, graph, saveProject, fail, impact } = workspace(t);
  const issue = { repo: 'example/shop', number: 7, title: 'Private title' };
  const project = saveProject(orders, undefined, issue);
  const knowledge = store.saveKnowledge(stock);
  fail(orders, 'demo', 2, 'target not found');
  fail(orders, 'demo', 2, 'target not found');
  fail(orders, 'demo', 3, 'target not found');
  fail(orders, 'local', 2, 'target not found');
  fail(orders, 'local', 2, 'timed out');
  fail(orders, 'local', 2);
  // These failures do not touch the queried locator.
  fail(orders, 'demo', 4, 'target not found');
  fail(orders, 'demo', undefined, 'unknown');
  fail({ ...orders, title: 'Unsaved' }, 'demo', 2, 'target not found');
  await graph.sync();

  const results = await impact({ locator: { name: 'Save', role: 'button', by: 'role' } });
  assert.equal(results.size, 2);
  const { failures, ...rest } = results.get(project.id);
  assert.deepEqual(rest, {
    source: 'project', id: project.id, version: 1, steps: [2, 3], issue: { repo: 'example/shop', number: 7 },
  });
  const order = (a: object, b: object) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  assert.deepEqual(failures.toSorted(order), [
    { kind: 'demo', cause: 'target not found', failedStep: 2, count: 2 },
    { kind: 'demo', cause: 'target not found', failedStep: 3, count: 1 },
    { kind: 'local', cause: 'target not found', failedStep: 2, count: 1 },
    { kind: 'local', cause: 'timed out', failedStep: 2, count: 1 },
    { kind: 'local', cause: undefined, failedStep: 2, count: 1 },
  ].toSorted(order));
  assert.deepEqual(results.get(knowledge.id), { source: 'knowledge', ...knowledge, steps: [1], failures: [], issue: undefined });

  store.request('delete', { id: project.id, base: 1 });
  await graph.sync();
  assert.deepEqual([...(await impact({ locator: save })).keys()], [knowledge.id]);
});

test('a route query matches start URLs and url assertions', async t => {
  const { store, graph, saveProject, steps } = workspace(t);
  const checks: Plan = { title: 'Checks', url: start, steps: [
    { action: 'request', method: 'GET', path: '/api', status: 200 },
    { action: 'url', path: '/items' },
    { action: 'url', path: '/done' },
  ] };
  const first = saveProject(checks).id;
  const second = store.saveKnowledge(stock).id;
  const elsewhere = store.saveKnowledge({ ...stock, url: 'https://example.org/stock' }).id;
  const demo = store.saveKnowledge({ ...stock, url: '/demo' }).id;
  await graph.sync();

  assert.deepEqual(await steps({ route: start }), new Map([[first, [0, 2]], [second, [2]]]));
  assert.deepEqual(await steps({ route: '/items' }),
    new Map([[first, [0, 2]], [second, [2]], [elsewhere, [2]], [demo, [2]]]));
  assert.deepEqual(await steps({ route: '/done' }), new Map([[first, [3]]]));
  assert.deepEqual(await steps({ route: '/demo' }), new Map([[demo, [0]]]));
  for (const route of ['/api', '/item', 'http://127.0.0.1:4321/other'])
    assert.deepEqual(await steps({ route }), new Map());
});

test('failures at a url assertion count toward its route', async t => {
  const { store, graph, fail, impact } = workspace(t);
  const { id } = store.saveKnowledge(stock);
  fail(stock, 'demo', 1, 'target not found');
  fail(stock, 'demo', 2, 'timed out');
  await graph.sync();
  assert.deepEqual((await impact({ route: '/items' })).get(id).failures,
    [{ kind: 'demo', cause: 'timed out', failedStep: 2, count: 1 }]);
});

test('unsafe and malformed queries are rejected', async t => {
  const { graph } = workspace(t);
  const queries: unknown[] = [
    {}, { route: '/items', locator: save }, { route: '/items', extra: true }, { route: 3 },
    { route: '/items?q=1' }, { route: '/token/abc12345' }, { route: start + '?q=1' },
    { route: 'http://127.0.0.1:4321/token/abc12345' }, { locator: { by: 'css', name: 'Save' } },
    { locator: { by: 'text', name: 'token=abc12345' } },
  ];
  for (const query of queries)
    await assert.rejects(graph.impact(query as Parameters<typeof graph.impact>[0]), JSON.stringify(query));
});

test('the graph follows new versions, restores and deletions', async t => {
  const { store, graph, db, saveProject, steps } = workspace(t);
  const { id } = saveProject(orders);
  const knowledge = store.saveKnowledge(orders);
  await graph.sync();
  assert.deepEqual(await steps({ locator: item }), new Map([[id, [1]], [knowledge.id, [1]]]));

  const shorter = { ...orders, steps: orders.steps.slice(1) };
  saveProject(shorter, { id, base: 1 });
  store.saveKnowledge(shorter, knowledge.id);
  await graph.sync();
  assert.deepEqual(await steps({ locator: item }), new Map());
  assert.deepEqual(await steps({ locator: save }), new Map([[id, [1, 2]], [knowledge.id, [1, 2]]]));

  store.request('restore', { id, base: 2, revision: 1 });
  await graph.sync();
  assert.deepEqual(await steps({ locator: item }), new Map([[id, [1]]]));

  store.request('delete', { id, base: 3 });
  await graph.sync();
  assert.deepEqual(await steps({ locator: item }), new Map());
  for (const table of ['graph_workflows', 'graph_references'])
    assert.equal(db.prepare(`SELECT count(*) AS rows FROM ${table} WHERE id = ?`).get(id).rows, 0);
});

test('an unchanged sync writes nothing and damaged graph rows are repaired', async t => {
  const { store, graph, db, saveProject, steps } = workspace(t);
  const { id } = saveProject({ ...orders, steps: [{ action: 'visible', locator: { by: 'text', name: 'Café "one" / \\ two' } }, ...orders.steps] });
  const knowledge = store.saveKnowledge(stock);
  await graph.sync();
  const tables = ['graph_workflows', 'graph_references'];
  const rows = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY source, id`).all());
  const before = rows();
  // Fail the sync on any write.
  for (const table of tables) for (const change of ['INSERT', 'UPDATE', 'DELETE'])
    db.exec(`CREATE TRIGGER ${table}_${change} BEFORE ${change} ON ${table} BEGIN SELECT RAISE(ABORT, 'write'); END`);
  await graph.sync();
  assert.deepEqual(rows(), before);

  for (const table of tables) for (const change of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER ${table}_${change}`);
  db.exec(`UPDATE graph_references SET step = step + 40 WHERE source = 'project';
    UPDATE graph_references SET route = 'private' WHERE source = 'knowledge' AND step = 0;
    INSERT INTO graph_workflows VALUES ('knowledge', 'private', 9223372036854775807, 'private');
    INSERT INTO graph_references VALUES ('knowledge', 'private', 1, 'click', NULL,
      (SELECT locator_key FROM graph_references WHERE source = 'knowledge' AND step = 1));`);
  assert.deepEqual(await steps({ locator: save }), new Map([[id, [3, 4]], [knowledge.id, [1]]]));
  await graph.sync();
  assert.deepEqual(rows(), before);
});

for (const [name, change] of [
  ['invalid JSON', "content = 'private'"],
  ['an unsupported action', "content = json_set(content, '$.plan.steps[1].action', 'private')"],
  ['a possible secret', "content = json_set(content, '$.plan.steps[0].value', 'password=abc')"],
  ['a mismatched title', "title = 'private'"],
]) {
  test(`a workflow with ${name} is omitted before and after a sync`, async t => {
    const { store, graph, db, saveProject, steps } = workspace(t);
    const healthy = store.saveKnowledge(stock).id;
    const project = saveProject(orders).id;
    const knowledge = store.saveKnowledge(orders).id;
    await graph.sync();
    assert.equal((await steps({ locator: save })).size, 3);
    db.exec(`UPDATE revisions SET ${change} WHERE id = '${project}'; UPDATE knowledge SET ${change} WHERE id = '${knowledge}'`);
    assert.deepEqual(await steps({ locator: save }), new Map([[healthy, [1]]]));
    await graph.sync();
    assert.deepEqual(await steps({ locator: save }), new Map([[healthy, [1]]]));
    assert.deepEqual(db.prepare('SELECT id FROM graph_workflows').all().map(row => row.id), [healthy]);
  });
}

test('a damaged current version hides its workflow without blocking others or falling back', async t => {
  const { store, graph, db, saveProject, steps } = workspace(t);
  const healthy = store.saveKnowledge(stock).id;
  const { id } = saveProject(orders);
  db.exec(`INSERT INTO revisions SELECT id, 9223372036854775807, title, saved, restoredFrom, review, content FROM revisions WHERE id = '${id}'`);
  await graph.sync();
  assert.deepEqual(await steps({ locator: save }), new Map([[healthy, [1]]]));
});

test('a damaged or sensitive issue link is left out and a later link appears without a sync', async t => {
  const { store, graph, impact } = workspace(t);
  const entry = store.saveKnowledge(orders);
  await graph.sync();
  const linked = async () => (await impact({ locator: save })).get(entry.id).issue;
  assert.equal(await linked(), undefined);
  for (const issue of [{ repo: 'private', number: 1 }, { repo: 'example/shop', number: 0 },
    { repo: 'example/sk-abcdefghijklmnop', number: 1 }, null]) {
    store.linkIssue(entry, issue);
    assert.equal(await linked(), undefined);
  }
  store.linkIssue(entry, { repo: 'example/shop', number: 9, title: 'Private title' });
  assert.deepEqual(await linked(), { repo: 'example/shop', number: 9 });
});

test('an issue link that contains a configured secret is left out', async t => {
  const previous = process.env.CASEWRIGHT_GITHUB_TOKEN;
  process.env.CASEWRIGHT_GITHUB_TOKEN = 'synthetic-marker';
  t.after(() => {
    if (previous === undefined) delete process.env.CASEWRIGHT_GITHUB_TOKEN;
    else process.env.CASEWRIGHT_GITHUB_TOKEN = previous;
  });
  const { store, graph, impact } = workspace(t);
  const entry = store.saveKnowledge(orders);
  store.linkIssue(entry, { repo: 'example/shop-synthetic-marker', number: 7 });
  await graph.sync();
  const result = (await impact({ locator: save })).get(entry.id);
  assert.deepEqual(result.steps, [2, 3]);
  assert.equal(result.issue, undefined);
});

test('references without a workflow row are cleared so later saves reach the graph', async t => {
  const { store, graph, db, steps } = workspace(t);
  const first = store.saveKnowledge(orders).id;
  await graph.sync();
  db.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO graph_references VALUES ('knowledge', 'deleted', 1, 'click', NULL, 'private');
    DELETE FROM graph_workflows;`);
  const second = store.saveKnowledge(stock).id;
  await graph.sync();
  assert.deepEqual(await steps({ locator: save }), new Map([[first, [2, 3]], [second, [1]]]));
  assert.equal(db.prepare('SELECT count(*) AS rows FROM graph_references WHERE id = ?').get('deleted').rows, 0);

  for (const table of ['graph_workflows', 'graph_references']) for (const change of ['INSERT', 'UPDATE', 'DELETE'])
    db.exec(`CREATE TRIGGER ${table}_${change} BEFORE ${change} ON ${table} BEGIN SELECT RAISE(ABORT, 'write'); END`);
  await graph.sync();
});

test('damaged run rows are not counted', async t => {
  const { store, graph, db, fail, impact } = workspace(t);
  const { id } = store.saveKnowledge(orders);
  for (let run = 0; run < 6; run++) fail(orders, 'demo', 2, 'timed out');
  db.exec(`UPDATE run_events SET cause = 'private' WHERE id = 1; UPDATE run_events SET passed = 2 WHERE id = 2;
    UPDATE run_events SET failed_step = 9223372036854775807 WHERE id = 3; UPDATE run_events SET created = 'private' WHERE id = 4;`);
  await graph.sync();
  assert.deepEqual((await impact({ locator: save })).get(id).failures,
    [{ kind: 'demo', cause: 'timed out', failedStep: 2, count: 2 }]);
});

test('the graph stores no values, notes, titles or locator text', async t => {
  const { store, graph, db } = workspace(t);
  const issue = { repo: 'example/shop', number: 7, title: 'Issue title' };
  store.request('save', { plan: orders, requirement: 'Requirement text', notes: 'Note text' }, 'Approved', issue);
  await graph.sync();
  const rows = JSON.stringify(['graph_workflows', 'graph_references'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
  assert.ok(rows.includes(start));
  for (const text of ['Pear', 'Requirement text', 'Note text', 'Issue title', 'example/shop', 'Orders', 'Saved', 'Approved'])
    assert.ok(!rows.includes(text), text);
});

async function studio(t: TestContext, compare?: Parameters<typeof makeServer>[2]) {
  const { file, db, impact, steps } = workspace(t);
  const server = makeServer(file, undefined, compare);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function post(path: string, body: object) {
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, path + ' ' + JSON.stringify(result));
    return result;
  }
  return { db, impact, steps, post };
}

const project = { plan: orders, requirement: '', notes: '' };

test('Studio updates the graph after a project save, restore or delete and a knowledge save', async t => {
  const { steps, post } = await studio(t);
  const { id } = await post('projects/save', project);
  assert.deepEqual(await steps({ locator: item }), new Map([[id, [1]]]));
  const shorter = { ...orders, steps: orders.steps.slice(1) };
  await post('projects/save', { ...project, plan: shorter, id, base: 1 });
  assert.deepEqual(await steps({ locator: item }), new Map());
  await post('projects/restore', { id, base: 2, revision: 1 });
  assert.deepEqual(await steps({ locator: item }), new Map([[id, [1]]]));

  const { token } = await post('approve', { plan: stock, reviewed: true });
  const knowledge = await post('knowledge/save', { plan: stock, token });
  assert.deepEqual(await steps({ locator: save }), new Map([[id, [2, 3]], [knowledge.id, [1]]]));
  await post('projects/delete', { id, base: 3 });
  assert.deepEqual(await steps({ locator: save }), new Map([[knowledge.id, [1]]]));
});

test('a failed graph update keeps every save and the next one repairs the graph', async t => {
  const { db, steps, post } = await studio(t);
  const { id } = await post('projects/save', project);
  db.exec("CREATE TRIGGER graph_full BEFORE INSERT ON graph_workflows BEGIN SELECT RAISE(ABORT, 'private'); END");
  const shorter = { ...orders, steps: orders.steps.slice(1) };
  assert.equal((await post('projects/save', { ...project, plan: shorter, id, base: 1 })).revision, 2);
  const { token } = await post('approve', { plan: stock, reviewed: true });
  const knowledge = await post('knowledge/save', { plan: stock, token });
  assert.equal(knowledge.version, 1);
  // The outdated graph never reports a link the current version dropped.
  assert.deepEqual(await steps({ locator: item }), new Map());
  assert.deepEqual([...(await steps({ locator: save })).keys()], [id]);

  db.exec('DROP TRIGGER graph_full');
  const { id: copy } = await post('projects/save', project);
  assert.deepEqual(await steps({ locator: save }), new Map([[id, [1, 2]], [knowledge.id, [1]], [copy, [2, 3]]]));
});

test('a failure recorded by Studio counts toward the saved workflow', async t => {
  const { impact, post } = await studio(t, async (_plan, _base, faulty) => faulty
    ? { passed: true, message: 'private' }
    : { passed: false, failedStep: 2, cause: 'timed out', message: 'private' });
  const plan = { ...orders, url: '/demo' };
  const { id } = await post('projects/save', { ...project, plan });
  const { token } = await post('approve', { plan, reviewed: true });
  await post('compare', { plan, token });
  assert.deepEqual((await impact({ locator: save })).get(id).failures,
    [{ kind: 'demo', cause: 'timed out', failedStep: 2, count: 1 }]);
});

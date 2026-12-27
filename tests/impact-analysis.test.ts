import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { blueprintDigest } from '../src/blueprint.js';
import { indexWorkspace } from '../src/graph-indexer.js';
import { analyzeImpact, formatImpactMarkdown } from '../src/impact-analysis.js';
import type { GraphConfidence, GraphEntity } from '../src/memory-store.js';
import type { Plan } from '../src/plan.js';
import { openProjects } from '../src/projects.js';
import { makeServer } from '../src/server.js';

const now = new Date('2026-06-10T12:00:00.000Z');
const changedAt = '2026-06-10T09:00:00.000Z';
const afterChange = '2026-06-10T10:00:00.000Z';
const file: GraphEntity = { kind: 'file', key: 'src/orders.ts' };
const symbol: GraphEntity = { kind: 'symbol', key: 'src/orders.ts#save' };

const orders: Plan = { title: 'Save an order', url: 'http://127.0.0.1:4321/orders', steps: [
  { action: 'visible', locator: { by: 'text', name: 'Saved' } },
] };

function workspace(t: TestContext) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-impact-')));
  const database = join(folder, 'projects.sqlite');
  const store = openProjects(database);
  const db = new DatabaseSync(database);
  t.after(() => {
    db.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  function save(plan: Plan, scenario?: object): GraphEntity {
    const { id } = store.request('save', { plan, requirement: '', notes: '', scenario }, 'Draft');
    return { kind: 'scenario', key: 'project/' + id };
  }
  function run(plan: Plan, created: string, { passed = true, kind = 'local', durationMs = 0 } = {}) {
    const planDigest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    store.metrics.recordRun(passed ? { passed, durationMs } : { passed, failedStep: 1 }, { kind, browser: 'chromium', planDigest });
    db.prepare('UPDATE run_events SET created = ? WHERE id = (SELECT max(id) FROM run_events)').run(created);
  }
  async function link(from: GraphEntity, to: GraphEntity, confidence: GraphConfidence = 'verified') {
    await store.graph.upsertNodes([from, to].map(entity => ({ ...entity, source: 'test', version: 1 })));
    await store.graph.upsertEdges([{ from, to, confidence, source: 'test', version: 1 }]);
  }
  async function index(files: Record<string, string>) {
    const root = join(folder, 'repo');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    assert.deepEqual((await indexWorkspace(root, store.graph)).rejected, []);
  }
  return { store, db, database, save, run, link, index, analyze: (change: object) => analyzeImpact(change, store, now) };
}

const diff = (path: string) => `diff --git a/${path} b/${path}
index 1111111..2222222 100644
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-export function save() {}
+export function save() { return 1; }
`;

const blueprintFile: GraphEntity = { kind: 'file', key: 'agents/orders.json' };
const blueprint = { ...JSON.parse(readFileSync('examples/blueprint.json', 'utf8')),
  agents: [] as object[], servers: [] as object[], skills: [] as object[], guardrails: [] as object[], seams: [] as object[] };

/** A file and its only export, both reached through a blueprint that one saved scenario names. */
async function covered(t: TestContext, plan = orders) {
  const context = workspace(t);
  const scenario = context.save(plan, {
    format: 'casewright-scenario/v1', kind: 'browser', blueprint: { digest: blueprintDigest(blueprint) }, payload: plan,
  });
  await context.index({ [blueprintFile.key]: JSON.stringify(blueprint) });
  await context.link(symbol, file);
  await context.link(blueprintFile, symbol);
  return { ...context, scenario };
}

test('a changed symbol with verified and current coverage is safe', async t => {
  const { analyze, run, scenario } = await covered(t);
  run(orders, afterChange);
  const report = await analyze({ diff: diff(file.key), changedAt });
  assert.deepEqual(report.files, [file.key]);
  assert.deepEqual(report.dependencies, { verified: [blueprintFile, scenario, symbol], inferred: [] });
  assert.deepEqual(report.scenarios.map(({ key, title, confidence, lastRun }) => ({ key, title, confidence, lastRun })), [
    { key: scenario.key, title: orders.title, confidence: 'verified', lastRun: { created: afterChange, passed: true } },
  ]);
  assert.deepEqual(report.regressionSuite, [scenario.key]);
  assert.deepEqual([report.unverifiedFiles, report.unverifiedEntities, report.staleEvidence], [[], [], []]);
  assert.deepEqual([report.safe, report.risk], [true, 'low']);
});

test('a link from an earlier revision of a workflow is not verified coverage', async t => {
  const { analyze, run, store, scenario } = await covered(t);
  const accounts: Plan = { ...orders, title: 'Accounts', url: 'http://127.0.0.1:4321/accounts' };
  store.request('save', { id: scenario.key.split('/')[1], base: 1, plan: accounts, requirement: '', notes: '' }, 'Draft');
  run(accounts, afterChange);
  for (const { key } of [blueprintFile, file]) {
    const report = await analyze({ files: [key], changedAt });
    assert.deepEqual(report.staleEvidence, []);
    assert.deepEqual(report.unverifiedFiles, [{ path: key, reason: 'inferred only' }]);
    assert.ok(report.dependencies.inferred.some(({ key }) => key === scenario.key));
    assert.deepEqual([report.scenarios[0].confidence, report.safe, report.risk], ['inferred', false, 'medium']);
  }
});

test('a verified link that cannot be checked against the current workflow is a gap', async t => {
  const { analyze, run, link, save } = workspace(t);
  await link(save(orders), file);
  run(orders, afterChange);
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.unverifiedFiles, [{ path: file.key, reason: 'inferred only' }]);
  assert.equal(report.safe, false);
});

test('inferred links stay apart from verified ones and are never enough for safe', async t => {
  const { analyze, run, link, save } = workspace(t);
  const scenario = save(orders), endpoint: GraphEntity = { kind: 'api_endpoint', key: 'GET /orders' };
  await link(endpoint, file);
  await link(scenario, endpoint, 'inferred');
  run(orders, afterChange);
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.dependencies, { verified: [endpoint], inferred: [scenario] });
  assert.deepEqual(report.unverifiedFiles, [{ path: file.key, reason: 'inferred only' }]);
  assert.deepEqual(report.unverifiedEntities, [{ ...endpoint, reason: 'inferred only' }]);
  assert.deepEqual([report.safe, report.risk], [false, 'medium']);
});

test('unmapped and empty changes are listed as unverified files', async t => {
  const { analyze } = await covered(t);
  const report = await analyze({ diff: `diff --git a/src/empty file.ts b/src/empty file.ts
new file mode 100644
index 0000000..e69de29
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
diff --git a/logo.png b/logo.png
index 1111111..2222222 100644
Binary files a/logo.png and b/logo.png differ
`, changedAt });
  assert.deepEqual(report.unverifiedFiles.map(({ path }) => path), ['logo.png', 'run.sh', 'src/empty file.ts']);
  assert.ok(report.unverifiedFiles.every(({ reason }) => reason === 'no scenario'));
  assert.deepEqual([report.safe, report.risk, report.scenarios], [false, 'high', []]);
});

test('an uncovered symbol is flagged even when a scenario covers its file', async t => {
  const { analyze, run, link } = await covered(t);
  const list: GraphEntity = { kind: 'symbol', key: 'src/orders.ts#list' };
  await link(list, file);
  // An importer's own symbol did not change.
  await link({ kind: 'file', key: 'src/index.ts' }, file);
  await link({ kind: 'symbol', key: 'src/index.ts#main' }, { kind: 'file', key: 'src/index.ts' });
  run(orders, afterChange);
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.unverifiedFiles, []);
  assert.deepEqual(report.unverifiedEntities, [{ ...list, reason: 'no scenario' }]);
  assert.deepEqual([report.safe, report.risk], [false, 'high']);
});

test('a modified blueprint reaches its scenario and flags MCP tools without coverage', async t => {
  const { analyze, save, index } = workspace(t);
  const blueprint = JSON.parse(readFileSync('examples/blueprint.json', 'utf8'));
  const path = 'agents/blueprint.json';
  await index({ [path]: JSON.stringify(blueprint) });
  const uncovered = await analyze({ files: [path] });
  const tools = blueprint.servers.flatMap(({ tools }) => tools.map(({ id }) => `${path}#${id}`));
  assert.ok(tools.length);
  assert.deepEqual(uncovered.unverifiedEntities.filter(({ kind }) => kind === 'mcp_tool'),
    tools.sort().map(key => ({ kind: 'mcp_tool', key, reason: 'no scenario' })));

  const scenario = save(orders, {
    format: 'casewright-scenario/v1', kind: 'agent', blueprint: { digest: blueprintDigest(blueprint) },
    payload: { title: 'Answer', prompt: 'List the orders.', expected: 'A list of orders.' },
  });
  await index({});
  const report = await analyze({ files: [path] });
  assert.deepEqual(report.regressionSuite, [scenario.key]);
  assert.equal(report.scenarios[0].confidence, 'verified');
  assert.deepEqual(report.unverifiedFiles, []);
  assert.equal(report.safe, false);
});

test('stale, missing and unusable runs are listed as stale evidence', async t => {
  const reasons = async (context: Awaited<ReturnType<typeof covered>>, change: object = { changedAt }) => {
    const report = await context.analyze({ files: [file.key], ...change });
    assert.equal(report.safe, false);
    assert.equal(report.risk, 'medium');
    return report.staleEvidence.map(({ scenario, ...rest }) => {
      assert.equal(scenario, context.scenario.key);
      return rest;
    });
  };
  const context = await covered(t);
  assert.deepEqual(await reasons(context), [{ reason: 'not run', lastRun: undefined }]);
  // The bundled demo says nothing about the changed application.
  context.run(orders, afterChange, { kind: 'demo' });
  assert.deepEqual(await reasons(context), [{ reason: 'not run', lastRun: undefined }]);
  const old = '2026-05-01T00:00:00.000Z', before = '2026-06-10T08:00:00.000Z';
  context.run(orders, old);
  assert.deepEqual(await reasons(context, { changedAt: '2026-04-01T00:00:00.000Z' }), [{ reason: 'older than 7 days', lastRun: old }]);
  context.run(orders, before);
  assert.deepEqual(await reasons(context), [{ reason: 'older than the change', lastRun: before }]);
  // This run started before the change and finished after it.
  context.run(orders, afterChange, { durationMs: 2 * 60 * 60 * 1000 });
  assert.deepEqual(await reasons(context), [{ reason: 'older than the change', lastRun: afterChange }]);
  // Git can print a time with an offset.
  assert.deepEqual(await reasons(context, { changedAt: '2026-06-10T11:00:00+02:00' }), [{ reason: 'older than the change', lastRun: afterChange }]);
  // Without a change time a recent run may still be older than the change.
  assert.deepEqual(await reasons(context, {}), []);
});

test('a data-row run or a plan run for an API scenario is not evidence', async t => {
  const { analyze, save, link, run, store } = workspace(t);
  const rows: Plan = { ...orders, title: 'Rows', steps: [
    { action: 'fill', locator: { by: 'label', name: 'Item' }, parameter: 'item', value: 'Pear' }, ...orders.steps,
  ], rows: [{ name: 'First', values: { item: 'Pear' } }, { name: 'Second', values: { item: 'Plum' } }] };
  const api = save(orders, { format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Orders', url: 'http://127.0.0.1:4321/orders', method: 'GET', status: 200 } });
  for (const scenario of [save(rows), api]) await link(scenario, file);
  const saved = [...store.graph.workflows()].find(({ plan }) => plan.title === 'Rows').plan;
  run(saved, afterChange);
  run(orders, afterChange);
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.staleEvidence.map(({ reason }) => reason).sort(), ['data rows', 'not run']);
  assert.equal(report.safe, false);
});

test('a deleted workflow is not coverage', async t => {
  const { analyze, store, scenario } = await covered(t);
  store.request('delete', { id: scenario.key.split('/')[1], base: 1 });
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.staleEvidence, [{ scenario: scenario.key, reason: 'workflow missing' }]);
  assert.deepEqual(report.unverifiedFiles, [{ path: file.key, reason: 'no scenario' }]);
  assert.deepEqual([report.scenarios, report.regressionSuite, report.safe], [[], [], false]);
});

test('failing scenarios come first in the regression suite, then verified ones', async t => {
  const { analyze, save, link, run, scenario } = await covered(t);
  const guessed: Plan = { ...orders, title: 'Guessed' }, failing: Plan = { ...orders, title: 'Failing' };
  const [guess, failed] = [save(guessed), save(failing)];
  await link(guess, file, 'inferred');
  await link(failed, file, 'inferred');
  for (const plan of [orders, guessed]) run(plan, afterChange);
  run(failing, afterChange);
  run(failing, afterChange, { passed: false });
  const report = await analyze({ files: [file.key], changedAt });
  assert.deepEqual(report.regressionSuite, [failed.key, scenario.key, guess.key]);
  assert.deepEqual(report.scenarios.filter(({ failing }) => failing).map(({ key }) => key), [failed.key]);
  assert.deepEqual([report.safe, report.risk], [false, 'high']);
});

test('a plan with a lint blocker is not safe', async t => {
  const empty: Plan = { ...orders, steps: [{ action: 'value', locator: { by: 'label', name: 'Item' }, value: '' }] };
  const { analyze, run } = await covered(t, empty);
  run(empty, afterChange);
  const report = await analyze({ files: [file.key], changedAt });
  assert.equal(report.scenarios[0].blockers.length, 1);
  assert.deepEqual([report.staleEvidence, report.safe, report.risk], [[], false, 'medium']);
});

test('a diff lists both names of a rename, quoted names and deleted files', async t => {
  const { analyze } = workspace(t);
  const { files } = await analyze({ diff: `diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts
diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"
index 1111111..2222222 100644
--- "a/src/caf\\303\\251.ts"
+++ "b/src/caf\\303\\251.ts"
@@ -1,2 +1,2 @@
--- a/not/a/file.ts
-diff --git a/fake b/fake
+++ b/not/a/file.ts
+same
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
index 1111111..0000000
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-export {};
` });
  assert.deepEqual(files, ['gone.ts', 'src/café.ts', 'src/new.ts', 'src/old.ts']);
});

test('the file limit counts each changed path once', async t => {
  const { analyze } = workspace(t);
  const modeChange = (path: string) => `diff --git a/${path} b/${path}\nold mode 100644\nnew mode 100755\n`;
  const paths = Array.from({ length: 1001 }, (_, i) => `f${i}`);
  const { files } = await analyze({ diff: paths.slice(1).map(modeChange).join('') });
  assert.equal(files.length, 1000);
  await assert.rejects(analyze({ diff: paths.map(modeChange).join('') }), /1 to 1,000/);
  // Both names of a rename count.
  const rename = 'diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n';
  assert.equal((await analyze({ diff: paths.slice(3).map(modeChange).join('') + rename })).files.length, 1000);
  await assert.rejects(analyze({ diff: paths.slice(2).map(modeChange).join('') + rename }), /1 to 1,000/);
});

test('invalid changes are rejected without quoting them', async t => {
  const { analyze } = workspace(t);
  const invalid: object[] = [
    {}, { files: [] }, { files: [file.key], diff: diff(file.key) }, { files: 'src/orders.ts' }, { files: [1] },
    { files: ['/etc/private'] }, { files: ['../private'] }, { files: ['src//private'] }, { files: ['src\\private'] },
    { files: ['private\n'] }, { files: ['a'.repeat(2001)] }, { files: ['private/token=abc12345'] },
    { files: Array.from({ length: 1001 }, (_, i) => `private${i}`) },
    { files: [file.key], changedAt: 'private' }, { files: [file.key], private: true },
    { diff: '' }, { diff: 'private' }, { diff: diff('../private') },
    // Without prefixes the names are ambiguous, and a merge diff has its own format.
    { diff: 'diff --git src/private.ts src/private.ts\nold mode 100644\nnew mode 100755\n' },
    { diff: '--- src/private.ts\n+++ src/private.ts\n@@ -1 +1 @@\n-a\n+b\n' },
    { diff: diff(file.key) + 'diff --cc private.ts\nindex 1,2..3\n' },
    { diff: diff(file.key).replace('@@ -1 +1 @@', '@@ -1,9 +1,9 @@') + 'private' },
  ];
  for (const change of invalid)
    await assert.rejects(analyze(change), error => error instanceof Error && !/private/.test(error.message), JSON.stringify(change).slice(0, 200));
});

test('the analyzer itself rejects a change that was not validated first', async t => {
  const { store, run } = await covered(t);
  run(orders, '2026-06-10T08:00:00.000Z');
  for (const change of [{ files: [], changedAt }, { files: [file.key], changedAt: 'yesterday' }, { files: ['../private'], changedAt }])
    await assert.rejects(analyzeImpact(change, store, now), /^Error: Send /);
});

test('Markdown names every gap and escapes untrusted text', async t => {
  const { analyze, save, link, run } = workspace(t);
  const scenario = save({ ...orders, title: '<b>@team</b> [x](http://evil.test)' });
  await link(scenario, file, 'inferred');
  const markdown = formatImpactMarkdown(await analyze({ files: [file.key, 'a|b`.md'] }));
  assert.match(markdown, /Not verified as safe/);
  assert.match(markdown, /Risk: high/);
  assert.match(markdown, /change time/);
  for (const heading of ['Regression suite', 'Dependencies', 'Unverified files', 'Unverified entities', 'Stale evidence'])
    assert.match(markdown, new RegExp('### ' + heading));
  assert.doesNotMatch(markdown, /<b>|@team|\]\(|a\|b/);

  const safe = await covered(t);
  safe.run(orders, afterChange);
  assert.doesNotMatch(formatImpactMarkdown(await safe.analyze({ files: [file.key], changedAt })), /Not verified as safe/);
});

/** A server that has not opened its storage yet. */
async function studio(t: TestContext, database: string) {
  const server = makeServer(database).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json' };
  async function request(path: string, init: RequestInit = {}) {
    const response = await fetch(origin + path, init);
    return { status: response.status, data: await response.json() };
  }
  const post = (body: object) => request('/api/impact', { method: 'POST', headers, body: JSON.stringify(body) });
  return { origin, headers, request, post };
}

test('an impact request leaves missing storage missing', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-impact-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { post } = await studio(t, join(folder, 'data', 'projects.sqlite'));
  assert.equal((await post({ files: [] })).status, 400);
  const { status, data } = await post({ files: [file.key] });
  assert.equal(status, 200);
  assert.deepEqual(data.report.unverifiedFiles, [{ path: file.key, reason: 'no scenario' }]);
  assert.deepEqual(readdirSync(folder), []);
});

test('an impact request reads existing storage without changing it', async t => {
  const { database, scenario, db } = await covered(t);
  const { post } = await studio(t, database);
  const report = async () => (await post({ files: [file.key] })).data.report;
  const stored = readFileSync(database);
  assert.deepEqual((await report()).regressionSuite, [scenario.key]);
  assert.deepEqual(readFileSync(database), stored);

  // An older database without the graph has no coverage, and only opening Studio's workspace adds the tables.
  db.exec('DROP TABLE graph_file_hashes');
  const older = readFileSync(database);
  assert.deepEqual((await report()).unverifiedFiles, [{ path: file.key, reason: 'no scenario' }]);
  assert.deepEqual(readFileSync(database), older);

  db.exec('PRAGMA user_version = 2');
  const { status, data } = await post({ files: [file.key] });
  assert.deepEqual([status, data.error], [400, 'Unsupported project database version. Update Studio.']);
});

test('the impact API validates a change and Dashboard reads only its counts', async t => {
  const outbound: string[] = [];
  const { fetch } = globalThis;
  const { origin, headers, request, post } = await studio(t, ':memory:');
  t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof fetch>) => {
    if (!String(args[0]).startsWith(origin)) outbound.push(String(args[0]));
    return fetch(...args);
  });
  const latest = () => request('/api/dashboard/impact');

  assert.deepEqual(await latest(), { status: 200, data: { impact: null } });
  assert.equal((await post({ files: ['../private'] })).status, 400);
  assert.equal((await post({ diff: 'private' })).status, 400);
  assert.equal((await request('/api/impact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.deepEqual((await latest()).data, { impact: null });

  const { status, data } = await post({ diff: diff('src/private.ts') });
  assert.equal(status, 200);
  assert.deepEqual(data.report.unverifiedFiles, [{ path: 'src/private.ts', reason: 'no scenario' }]);
  assert.match(data.markdown, /Not verified as safe/);
  assert.deepEqual((await latest()).data, { impact: {
    created: data.report.created, safe: false, risk: 'high',
    files: 1, scenarios: 0, unverifiedFiles: 1, unverifiedEntities: 0, staleEvidence: 0,
  } });

  for (const method of ['POST', 'PUT', 'DELETE'])
    assert.equal((await request('/api/dashboard/impact', { method, headers })).status, 405);
  assert.equal((await request('/api/dashboard/impact', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.deepEqual(outbound, []);
});

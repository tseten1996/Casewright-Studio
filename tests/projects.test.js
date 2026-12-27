import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import { knowledgePlan, openProjects, workflowHeads } from '../src/projects.js';
import { fromPlan } from '../src/scenario.js';

const initial = { plan, requirement: 'No drivers', notes: 'Synthetic' };

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'casewright-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'projects.sqlite');
}

test('saved revisions survive restart, rollback preserves later work and stale tabs cannot write', t => {
  const file = database(t);
  const first = openProjects(file);
  const { id } = first.request('save', initial);
  first.close();
  const db = openProjects(file);
  const other = openProjects(file);
  t.after(() => { db.close(); other.close(); });
  const edit = { ...initial, id, base: 1, requirement: 'Changed', notes: '', plan: { ...plan, title: 'Second' } };
  db.request('save', edit);
  for (const action of ['save', 'restore', 'delete'])
    assert.throws(() => other.request(action, { ...edit, revision: 1 }), { status: 409 });
  assert.throws(() => db.request('restore', { id, base: 2, revision: 9 }));
  const restored = db.request('restore', { id, base: 2, revision: 1 });
  assert.equal(restored.review, 'Draft');
  assert.equal(restored.restoredFrom, 1);
  assert.equal(restored.revision, 3);
  assert.deepEqual(restored.plan, plan);
  assert.equal(restored.notes, initial.notes);
  assert.equal(restored.requirement, initial.requirement);
  assert.equal(db.request('read', { id, revision: 2 }).requirement, 'Changed');
  assert.deepEqual(db.request('history', { id }).revisions.map(r => r.revision), [3, 2, 1]);
  const copy = db.request('save', initial);
  db.request('delete', { id, base: 3 });
  assert.deepEqual(db.request('list').projects.map(p => p.id), [copy.id]);
  assert.throws(() => db.request('read', { id, revision: 1 }), { status: 404 });
  assert.throws(() => db.request('save', { ...edit, base: 3 }), { status: 409 });
});

test('invalid and sensitive snapshots never enter history', t => {
  const db = openProjects(':memory:');
  t.after(db.close);
  for (const patch of [
    { notes: 'a'.repeat(24001) }, { requirement: 'Bearer synthetic' },
    { plan: { ...plan, url: 'https://example.org/reset/token/abc' } },
    { plan: { ...plan, steps: [] } },
    { plan: { ...plan, steps: [
      { action: 'fill', locator: { by: 'label', name: 'Password' }, value: 'synthetic' },
      plan.steps.at(-1),
    ] } },
  ]) assert.throws(() => db.request('save', { ...initial, ...patch }));
  assert.deepEqual(db.request('list').projects, []);
});

test('rejects corrupt stored plans and refuses future schemas without overwriting them', t => {
  const file = database(t);
  const db = openProjects(file);
  const saved = db.request('save', initial);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("UPDATE revisions SET content = '{}'");
  raw.close();
  const reopened = openProjects(file);
  assert.throws(() => reopened.request('read', saved), /invalid/);
  reopened.close();
  const newer = new DatabaseSync(file);
  newer.exec('PRAGMA user_version = 2');
  assert.throws(() => openProjects(file), /Unsupported/);
  assert.equal(newer.prepare('PRAGMA user_version').get().user_version, 2);
  newer.close();
});

test('a server restart preserves the project but drops approval and raw run data', async t => {
  const { makeServer } = await import('../src/server.js');
  const { once } = /** @type {{once?: typeof import('node:events').once}} */ (await import('node:events'));
  const file = database(t);
  async function start() {
    const server = makeServer(file).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    return {
      close: () => new Promise(resolve => server.close(resolve)),
      async post(path, body, status = 200) {
        const response = await fetch(origin + '/api/' + path, {
          method: 'POST',
          headers: { origin, 'Content-Type': 'application/json', 'X-Casewright': 'studio' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, status);
        return response.json();
      },
    };
  }
  const first = await start();
  let token, saved;
  try {
    ({ token } = await first.post('approve', { plan, reviewed: true }));
    saved = await first.post('projects/save', { ...initial, token, report: 'private log' });
  } finally {
    await first.close();
  }
  const second = await start();
  try {
    const opened = await second.post('projects/read', { id: saved.id, revision: 1 });
    assert.deepEqual(opened.plan, plan);
    assert.equal(opened.review, 'Approved');
    assert.ok(!('token' in opened || 'report' in opened));
    await second.post('run', { plan, token }, 403);
  } finally {
    await second.close();
  }
});

test('project filters distinguish ordinary routes and prose from credential values', t => {
  const db = openProjects(':memory:');
  t.after(db.close);
  for (const path of ['reset-password/confirm', 'settings/api-key/new']) {
    const saved = db.request('save', {
      ...initial, plan: { ...plan, url: 'https://example.org/' + path },
      requirement: 'Show an error when the token: field is empty',
    });
    assert.equal(saved.revision, 1);
  }
  for (const [patch, message] of [
    [{ requirement: 'token: abcdefgh' }, /Requirement/],
    [{ notes: 'api-key=12345678' }, /Notes/],
    [{ plan: { ...plan, title: 'password: abcdefgh' } }, /Title/],
    [{ plan: { ...plan, url: 'https://example.org/%ZZ' } }, /Start URL.*percent/],
    [{ plan: { ...plan, url: 'https://example.org/%74oken/opaque' } }, /Start URL/],
    [{ plan: { ...plan, url: 'https://example.org/reset-password/abcdefgh' } }, /Start URL/],
  ]) assert.throws(() => db.request('save', { ...initial, ...patch }), message);
  for (const name of ['Email', 'Phone', 'Password']) {
    for (const action of ['fill', 'selectOption', 'value', 'notValue']) {
      const steps = [{ action, locator: { by: 'label', name }, value: 'synthetic' }, ...plan.steps];
      assert.throws(() => db.request('save', { ...initial, plan: { ...plan, steps } }), /Step 1.*sensitive field/);
    }
  }
  assert.equal(db.request('list').projects.length, 2);
  assert.throws(() => db.request('unknown', {}), { status: 404 });
});

test('file-backed databases restrict permissions on creation and reopen', { skip: process.platform === 'win32' }, t => {
  const file = database(t);
  openProjects(file).close();
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  openProjects(file).close();
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('ordinary credential routes, validation messages and Basic labels survive reopening', t => {
  const db = openProjects(':memory:');
  t.after(db.close);
  for (const path of [
    'reset-password/request', 'reset-password/sent', 'magic-link/sent',
    'settings/api-key/edit', 'token/refresh', 'account/password/change',
  ]) {
    const url = 'https://example.org/' + path;
    const saved = db.request('save', { ...initial, plan: { ...plan, url } });
    assert.equal(db.request('read', saved).plan.url, url);
  }
  for (const requirement of [
    'Show "Password: required" when the field is blank',
    'The api-key: optional hint should appear',
    'Fill the Basic details section and save',
    'Verify the Bearer token label',
    'Bearer token',
  ]) {
    const steps = [{ action: 'visible', locator: { by: 'text', name: 'Basic plan' } }];
    const saved = db.request('save', { ...initial, requirement, plan: { ...plan, steps } });
    assert.equal(db.request('read', saved).requirement, requirement);
  }
});

test('credential-shaped values in URLs, headers and assignments stay out of storage', t => {
  const db = openProjects(':memory:');
  t.after(db.close);
  for (const path of ['magic-link/a1B2c3D4e5F6', 'token/0123456789abcdef',
    'reset-password/eyJhbGciOiJIUzI1NiJ9.eyJ0ZXN0IjoxfQ.signature', 'api-key/ZXhhbXBsZTp0ZXN0']) {
    const url = 'https://example.org/' + path;
    assert.throws(() => db.request('save', { ...initial, plan: { ...plan, url } }), /Start URL/);
  }
  for (const requirement of ['Use Basic ZXhhbXBsZTp0ZXN0 here', 'Use Bearer test-123456789 here',
    'password="abc12345"', 'password: P@ssword!', 'token: 0123456789abcdef']) {
    assert.throws(() => db.request('save', { ...initial, requirement }), /Requirement/);
  }
  assert.deepEqual(db.request('list').projects, []);
});

test('only valid requests persist independently of project revisions', t => {
  const file = database(t);
  const store = openProjects(file);
  try {
    for (const value of [null, 42, '', '  ', 'a'.repeat(1001), 'a\0b', 'password=abc', 'sk-abcdefgh123456'])
      assert.throws(() => store.submitRequest(value), { status: 400 });
    store.submitRequest('  test the invoice approval flow  ');
    store.submitRequest("check the user's <button>");
    assert.deepEqual(store.request('list').projects, []);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT body FROM requests ORDER BY id').all().map(row => row.body),
    ['test the invoice approval flow', "check the user's <button>"]);
});

test('configured GitHub credentials cannot enter project revisions or saved requests', t => {
  const previous = process.env.CASEWRIGHT_GITHUB_TOKEN;
  process.env.CASEWRIGHT_GITHUB_TOKEN = 'synthetic-github-value';
  t.after(() => {
    if (previous === undefined) delete process.env.CASEWRIGHT_GITHUB_TOKEN;
    else process.env.CASEWRIGHT_GITHUB_TOKEN = previous;
  });
  const store = openProjects(database(t));
  t.after(() => store.close());
  const title = 'Use synthetic-github-value here';
  assert.throws(() => store.request('save', { ...initial, plan: { ...plan, title } }), /Title.*secret/);
  assert.throws(() => store.submitRequest(title), /Request.*secret/);
  assert.deepEqual(store.request('list').projects, []);
});

test('knowledge entries survive restart and distinguish workflows with the same title', t => {
  const file = database(t);
  const first = openProjects(file);
  const original = first.saveKnowledge(plan);
  const copy = first.saveKnowledge(plan);
  first.updateRuns(original, { clean: 2, failures: 1 });
  first.close();
  const db = openProjects(file);
  t.after(() => db.close());
  const edited = db.saveKnowledge({ ...plan, steps: plan.steps.slice(0, -1) }, original.id);
  assert.equal(edited.version, 2);
  assert.notEqual(original.id, copy.id);
  assert.deepEqual(db.readKnowledge(original).plan, plan);
  assert.deepEqual(db.readKnowledge(original).runs, { clean: 2, failures: 1 });
  assert.deepEqual(db.readKnowledge(copy).runs, { clean: 0, failures: 0 });
  assert.deepEqual(db.readKnowledge(edited).runs, { clean: 0, failures: 0 });
  assert.deepEqual(db.readKnowledge(copy).spec, db.readKnowledge(original).spec);
  assert.throws(() => db.readKnowledge({ ...copy, version: 2 }), { status: 404 });
});

test('requests rank only the latest version of each workflow by distinct matching words', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const first = store.saveKnowledge(plan);
  const edited = { ...plan, title: 'Driver registration' };
  const next = store.saveKnowledge(edited, first.id);
  const title = 'Blank form';
  const other = { ...store.saveKnowledge({ ...plan, title }), title };
  const before = store.listKnowledge();
  const latest = { ...next, title: edited.title };
  const search = text => store.submitRequest(text).matches;
  assert.deepEqual(search('Please test BLANK license!'), [other, latest]);
  assert.deepEqual(search('Add driver'), [other, latest]);
  assert.deepEqual(search('REGISTRATION license license'), [latest, other]);
  assert.deepEqual(search('reject'), []);
  assert.equal(store.submitRequest('reject').draft, undefined);
  assert.deepEqual(search('Test the drive flow'), []);
  assert.deepEqual(search('Please verify the workflow'), []);
  assert.deepEqual(store.listKnowledge(), before);
});

test('drafts combine complete compatible workflows once in rank order', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const first = store.saveKnowledge({ ...plan, title: 'Invoice' });
  const best = store.saveKnowledge({ ...plan, title: 'Invoice review' }, first.id);
  const extra = store.saveKnowledge({ ...plan, title: 'Invoice', steps: plan.steps.slice(-1) });
  const different = store.saveKnowledge({ ...plan, title: 'Invoice', url: 'https://example.org' });
  const long = store.saveKnowledge({ ...plan, title: 'Invoice', steps: Array(80).fill(plan.steps.at(-1)) });
  const compose = selected => store.composeDraft('Invoice review', selected);
  assert.equal(store.submitRequest('Invoice review').draft, undefined);
  for (const selection of [undefined, [], [null], [first], [best, best]])
    assert.throws(() => compose(selection), { status: 400 });
  assert.throws(() => store.composeDraft('unrelated', [best]), /current matches/);
  assert.throws(() => compose([best, different]), /start URL/);
  assert.throws(() => compose([best, long]), /80 steps/);
  assert.deepEqual(compose([extra]).plan, { ...plan, title: 'Invoice', steps: plan.steps.slice(-1) });
  const draft = compose([extra, best]);
  assert.deepEqual(draft.sources, [{ ...best }, { ...extra }]);
  assert.deepEqual(draft.plan, { ...plan, title: 'Invoice review', steps: [...plan.steps, plan.steps.at(-1)] });
  assert.equal(store.submitRequest('unrelated').draft, undefined);
});

test('tampered steps and credentials cannot enter a request draft', t => {
  const file = database(t);
  const store = openProjects(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); });
  const first = store.saveKnowledge(plan);
  store.saveKnowledge(plan, first.id);
  db.exec("UPDATE knowledge SET content = json_set(content, '$.plan.steps[2].value', 'password=abc') WHERE version = 2");
  const rejected = store.submitRequest('license');
  assert.equal(rejected.skipped, 1);
  assert.deepEqual(rejected.matches, []);
  assert.equal(rejected.draft, undefined);
  db.exec("UPDATE knowledge SET content = json_set(content, '$.plan.steps[0].action', 'evaluate') WHERE version = 2");
  const valid = store.saveKnowledge(plan);
  const result = store.submitRequest('license');
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.matches, [{ ...valid, title: plan.title }]);
  assert.deepEqual(store.composeDraft('license', [valid]).sources, [{ ...valid }]);
});

test('workflow summaries expose only issue metadata supplied by the server for that version', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const issue = { repo: 'org/app', number: 17, title: '<b>Drivers</b>' };
  const runs = { clean: 3, failures: 1 };
  const draft = store.request('save', { ...initial, issue, runs });
  assert.equal(draft.runs, undefined);
  assert.equal(store.request('list').projects[0].issue, undefined);
  store.request('save', { ...initial, id: draft.id, base: 1 }, 'Approved', issue, runs);
  const opened = store.request('open', { id: draft.id, revision: 2 });
  assert.deepEqual(opened.issue, issue);
  assert.deepEqual(opened.runs, runs);
  assert.deepEqual(store.request('list').projects[0].issue, issue);
  const saved = store.saveKnowledge(plan);
  store.linkIssue(saved, issue);
  store.saveKnowledge(plan, saved.id);
  assert.deepEqual(store.listKnowledge().map(row => row.issue), [undefined, issue]);
  assert.deepEqual(store.readKnowledge(saved).issue, issue);
  assert.deepEqual(store.readKnowledge(saved).plan, plan);
});

test('saved requests delete independently and a stale row cannot delete its replacement', t => {
  const file = database(t);
  const store = openProjects(file);
  try {
    store.submitRequest('Check invoice');
    store.submitRequest('Check invoice');
    const [latest, earlier] = store.listRequests().requests;
    assert.ok(latest.id > earlier.id);
    assert.throws(() => store.deleteRequest({ ...latest, id: null }), { status: 400 });
    store.deleteRequest(latest);
    assert.deepEqual(store.listRequests().requests, [earlier]);
    store.submitRequest('Check receipt');
    assert.throws(() => store.deleteRequest(latest), { status: 404 });
    store.deleteRequest(earlier);
  } finally {
    store.close();
  }
  const reopened = openProjects(file);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listRequests().requests.map(row => row.body), ['Check receipt']);
});

test('batch choices exclude changed plans even when the stored review and spec are intact', t => {
  const file = database(t);
  const store = openProjects(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); });
  store.request('save', initial, 'Approved');
  store.saveKnowledge({ ...plan, title: 'Knowledge workflow' });
  const refs = store.saveChoices();
  assert.equal(refs.length, 2);
  for (const table of ['revisions', 'knowledge'])
    db.exec(`UPDATE ${table} SET content = json_set(content, '$.plan.title', 'Different workflow')`);
  assert.deepEqual(store.saveChoices(), []);
  for (const ref of refs) assert.throws(() => store.approvedPlan(ref), { status: 409 });
});

test('workflow credential checks cover step values, parameters, row names and cells equally', () => {
  const step = plan.steps[2];
  for (const value of ['access_token=short', 'client_secret=short', 'mysecret: abc']) {
    for (const candidate of [
      { steps: [{ ...step, value }] },
      { steps: [{ ...step, parameter: value }] },
      { steps: [{ ...step, parameter: 'City' }], rows: [{ name: value, values: { City: 'Paris' } }] },
      { steps: [{ ...step, parameter: 'City' }], rows: [{ name: 'Example', values: { City: value } }] },
    ]) assert.throws(() => knowledgePlan({ ...plan, ...candidate }), /credentials|sensitive/i);
  }
});

test('composition keeps one workflow intact and explains fixed values for multiple workflows', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const step = plan.steps[2];
  const workflow = {
    ...plan, title: 'Invoice', steps: [{ ...step, parameter: 'City' }],
    rows: [{ name: 'Example', values: { City: 'Paris' } }],
  };
  const first = store.saveKnowledge(workflow);
  const second = store.saveKnowledge({ ...workflow, title: 'Invoice review' });
  const compose = selected => store.composeDraft('Invoice', selected);
  assert.deepEqual(compose([first]).plan, workflow);
  const combined = compose([first, second]);
  assert.deepEqual(combined.plan.steps, [step, step]);
  assert.equal(combined.plan.rows, undefined);
  assert.match(combined.warning, /parameters and data rows/i);
  assert.deepEqual(compose([second]).plan.rows, workflow.rows);
});

test('a damaged revision can still be listed and deleted', t => {
  const file = database(t);
  const projects = openProjects(file);
  t.after(projects.close);
  const { id } = projects.request('save', initial);
  const db = new DatabaseSync(file);
  db.prepare('UPDATE revisions SET content = ? WHERE id = ?').run('broken synthetic data', id);
  db.close();
  assert.equal(projects.request('list').projects[0].id, id);
  assert.deepEqual(projects.request('delete', { id, base: 1 }), { deleted: true });
  assert.deepEqual(projects.request('list').projects, []);
});

test('composition requires matching login state paths across all workflows', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const loginStatePath = 'playwright/.auth/reviewer.json';
  const first = store.saveKnowledge({ ...plan, title: 'Invoice list', loginStatePath });
  const second = store.saveKnowledge({ ...plan, title: 'Invoice details', loginStatePath });
  const other = store.saveKnowledge({ ...plan, title: 'Invoice edit', loginStatePath: 'playwright/.auth/editor.json' });
  const publicPage = store.saveKnowledge({ ...plan, title: 'Invoice help' });
  const compose = selected => store.composeDraft('Invoice', selected);
  assert.equal(compose([first, second]).plan.loginStatePath, loginStatePath);
  assert.throws(() => compose([first, other]), /same login state path/);
  assert.throws(() => compose([first, publicPage]), /same login state path/);
});

test('restoring a discarded proposal allows exact draft approval and approval stays final', t => {
  const db = openProjects(database(t));
  t.after(() => db.close());
  const { history } = db;
  const id = history.record('mock', 'repair', { choice: 1 }, true, 'digest');
  history.decide(id, 'added');
  history.decide(id, 'discarded');
  history.approve(id, 'digest');
  assert.equal(history.list()[0].decision, 'discarded');
  history.decide(id, 'added');
  history.approve(id, 'other');
  assert.equal(history.list()[0].decision, 'added');
  history.approve(id, 'digest');
  history.decide(id, 'discarded');
  history.decide(id, 'added');
  assert.equal(history.list()[0].decision, 'approved');
});

test('agent records survive restart and deletion cannot be undone by a late decision', t => {
  const file = database(t);
  const first = openProjects(file);
  assert.throws(() => first.history.record('mock', 'check', { operation: 'Bearer private-example' }, false), /secret/);
  const id = first.history.record('mock', 'repair', { choice: 1 }, true, 'digest');
  first.history.decide(id, 'added');
  first.close();
  const db = openProjects(file);
  t.after(() => db.close());
  assert.equal(db.history.list().length, 1);
  assert.equal(db.history.list()[0].decision, 'added');
  db.history.delete(id);
  db.history.approve(id, 'digest');
  assert.deepEqual(db.history.list(), []);
});

test('opening a database from before the graph adds its current workflows', async t => {
  const file = database(t);
  const before = openProjects(file);
  const project = before.request('save', initial);
  const knowledge = before.saveKnowledge(plan);
  const damaged = before.saveKnowledge(plan);
  before.close();
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE graph_references; DROP TABLE graph_workflows');
  db.prepare("UPDATE knowledge SET content = 'private' WHERE id = ?").run(damaged.id);
  db.close();

  const store = openProjects(file);
  t.after(() => store.close());
  const found = await store.graph.impact({ route: plan.url });
  assert.deepEqual(found.map(({ source, id, version }) => ({ source, id, version })), [
    { source: 'knowledge', ...knowledge }, { source: 'project', id: project.id, version: 1 },
  ]);
  assert.deepEqual(store.request('read', { id: project.id, revision: 1 }).plan, plan);
});

test('a graph that cannot be updated does not stop the database from opening', async t => {
  const file = database(t);
  const before = openProjects(file);
  const { id } = before.request('save', initial);
  before.close();
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER graph_full BEFORE INSERT ON graph_workflows BEGIN SELECT RAISE(ABORT, 'private'); END");

  const store = openProjects(file);
  t.after(() => store.close());
  assert.deepEqual(store.request('read', { id, revision: 1 }).plan, plan);
  db.exec('DROP TRIGGER graph_full');
  await store.graph.sync();
  assert.deepEqual((await store.graph.impact({ route: plan.url })).map(match => match.id), [id]);
});

test('an optional scenario is saved with its revision, and rows without one still open', t => {
  const file = database(t);
  const store = openProjects(file);
  t.after(() => store.close());
  const api = {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Orders', url: 'https://example.org/orders', method: 'GET', status: 200 },
  };
  const { id } = store.request('save', { ...initial, scenario: fromPlan(plan) });
  assert.deepEqual(store.request('read', { id, revision: 1 }).scenario, fromPlan(plan));
  store.request('save', { ...initial, id, base: 1, scenario: api });
  store.request('save', { ...initial, id, base: 2 });
  assert.equal('scenario' in store.request('read', { id, revision: 3 }), false);

  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const head = () => [...workflowHeads(db, { source: 'project', id })][0];
  assert.equal(head().scenario, undefined);
  assert.deepEqual(store.request('restore', { id, base: 3, revision: 2 }).scenario, api);
  assert.deepEqual(head().scenario, api);
});

test('a scenario that is invalid, holds a secret or wraps another plan is never saved', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  for (const scenario of [
    null, { ...fromPlan(plan), kind: 'other' }, fromPlan({ ...plan, title: 'Another plan' }),
    { format: 'casewright-scenario/v1', kind: 'agent', payload: { title: 'Key', prompt: 'token=synthetic1', expected: 'None' } },
  ]) assert.throws(() => store.request('save', { ...initial, scenario }));
  assert.deepEqual(store.request('list').projects, []);
});

test('an approved plan stays approved when a scenario is saved beside it', t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const { id } = store.request('save', { ...initial, scenario: fromPlan(plan) }, 'Approved');
  assert.deepEqual(store.approvedPlan({ source: 'project', id, version: 1 }), plan);
});

test('a scenario URL with an encoded configured secret leaves no revision', t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  process.env.MODEL_API_KEY = 'configured-canary';
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const url = 'https://example.org/%63onfigured-canary';
  const scenario = {
    format: 'casewright-scenario/v1', kind: 'api', payload: { title: 'Orders', url, method: 'GET', status: 200 },
  };
  assert.throws(() => store.request('save', { ...initial, scenario }), /possible secret/);
  assert.throws(() => store.request('save', { ...initial, plan: { ...plan, url } }), /possible secret/);
  assert.deepEqual(store.request('list').projects, []);
});

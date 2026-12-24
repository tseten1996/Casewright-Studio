import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { OpenAIResponsesModel } from '@openai/agents-openai';
import { mockProvider } from '../src/mock-provider.js';
import type { PlanLocator } from '../src/plan.js';
import { openProjects } from '../src/projects.js';
import { makeServer } from '../src/server.js';

const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const store: PlanLocator = { by: 'role', role: 'button', name: 'Store' };
const load: PlanLocator = { by: 'role', role: 'button', name: 'Load' };
const item: PlanLocator = { by: 'label', name: 'Item' };
const status: PlanLocator = { by: 'testId', name: 'status' };

// Work the page starts during navigation, before the first step.
const loads: Record<string, string> = {
  '/late': `<script>fetch('/held')</script>`,
  '/crowded': Array.from({ length: 500 }, (_, index) => `<img src="/api/200?${index}">`).join(''),
};
const clicks: Record<string, string> = {
  '/http-500': `fetch('/api/500?key=query-private')`,
  '/http-404': `fetch('/api/404?key=query-private')`,
  '/exception': `throw new Error('exception-private')`,
  '/console': `console.error('console-private')`,
  '/late': `fetch('/release')`,
  '/crowded': `fetch('/api/500')`,
};

// The remote adapter runs through a spy, so each call is one the provider would have received.
async function workspace(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-triage-'));
  const file = join(folder, 'projects.sqlite');
  const projects = openProjects(file);
  const env = process.env;
  process.env = { ...env, CASEWRIGHT_AGENT_PROVIDER: 'openai', OPENAI_API_KEY: 'fake-key-290' };
  t.after(() => {
    process.env = env;
    projects.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const calls = t.mock.method(OpenAIResponsesModel.prototype, 'getResponse',
    () => mockProvider({ choice: 0 }).getResponse());
  const logs = (['log', 'warn', 'error'] as const).map(name => t.mock.method(console, name, () => {}));
  async function listen(server: Server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }

  const app = { status: 'Ready' };
  let release: () => void;
  const target = await listen(createServer((req, res) => {
    if (req.url === '/held') {
      release = () => res.writeHead(500).end('response-private');
      return;
    }
    if (req.url === '/release') {
      // Step 2 waits four seconds for its missing target, so this response arrives during it.
      setTimeout(release, 500);
      return res.end();
    }
    const code = /^\/api\/(\d+)/.exec(req.url)?.[1];
    if (code) return res.writeHead(Number(code)).end('response-private');
    res.setHeader('Content-Type', 'text/html');
    res.end(`<label>Item<input oninput="if (this.value === 'Bad') fetch('/api/500')"></label>
      <button onclick="${clicks[req.url] ?? ''}">Load</button><button>Store</button>
      <output data-testid="status">${app.status}</output>${loads[req.url] ?? ''}`);
  }));

  // Keep traces out of the user's home folder. The server reads it only here.
  const { HOME, USERPROFILE } = process.env;
  Object.assign(process.env, { HOME: folder, USERPROFILE: folder });
  const server = makeServer(file, target);
  for (const [name, value] of Object.entries({ HOME, USERPROFILE })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const origin = await listen(server);

  async function post(path: string, body: object, expected = 200) {
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(result));
    return result;
  }
  async function local(path: string, steps: object[], rows?: object[]) {
    const plan = { title: 'Save item', url: target + path, steps, ...rows && { rows } };
    const { token } = await post('approve', { plan, reviewed: true });
    const body = { plan, token, confirm: true };
    const run = await post('local', { ...body, ...await post('local-confirm', body) });
    const repair = (route: string, expected: number, trace = run.trace) => post(route,
      { plan, token, trace, adapter: 'openai', agentProvider: 'openai', consent: true }, expected);
    return { plan, token, run, repair };
  }
  return { post, local, calls, logs, app, file, target, memory: projects.memory, history: projects.history };
}

const missingAfterLoad = [
  { action: 'click', locator: load }, { action: 'click', locator: save }, { action: 'visible', locator: item },
];

for (const [path, evidence] of [
  ['/http-500', { serverErrors: 1, pageErrors: 0 }], ['/exception', { serverErrors: 0, pageErrors: 1 }],
] as const) {
  test(path + ' before a missing target blocks both repair routes, even with an approved repair', async t => {
    const { post, local, calls, logs, file, target, memory, history } = await workspace(t);
    await memory.recordApprovedRepair({ route: target + path, before: save, after: store });
    const { plan, token, run, repair } = await local(path, missingAfterLoad);
    assert.equal(run.cause, 'target not found');
    assert.deepEqual(run.triage, { verdict: 'likely-app-bug',
      evidence: { failedStep: 2, consoleErrors: 0, planPassed: false, locatorPasses: 0, ...evidence } });
    assert.match(run.message, /^Step 2 failed\. .*Likely app bug\. .*Request proof.*issue draft/);
    for (const route of ['heal', 'repair']) {
      assert.match((await repair(route, 409)).error, /Likely app bug\. .*Request proof/);
      // The verdict must not replace the approval check.
      assert.match((await post(route, { plan, token: 'other', trace: run.trace }, 403)).error, /approve this version/);
    }
    assert.equal(calls.mock.callCount(), 0);
    assert.deepEqual(history.list(), []);
    for (const text of [JSON.stringify(run), readFileSync(file, 'latin1'), JSON.stringify(logs.map(log => log.mock.calls))])
      assert.doesNotMatch(text, /-private/);

    // Triage leaves the approval usable, and a manual locator edit still works.
    await post('local-confirm', { plan, token, confirm: true });
    const edited = { ...plan, steps: plan.steps.with(1, { action: 'click', locator: store }) };
    await post('local-confirm', { plan: edited, token, confirm: true }, 403);
    assert.ok((await post('approve', { plan: edited, reviewed: true })).token);
  });
}

for (const [path, reason] of [
  ['/late', 'to a request that started during navigation'], ['/crowded', 'beyond the 500 listed requests'],
]) {
  test('an HTTP 500 response ' + reason + ' still blocks repair', async t => {
    const { local, calls } = await workspace(t);
    const { run, repair } = await local(path, missingAfterLoad);
    assert.equal(run.cause, 'target not found');
    if (path === '/late') assert.deepEqual(run.requests.filter(({ status }) => status === 500),
      [{ method: 'GET', path: '/held', step: null, status: 500 }]);
    else assert.deepEqual([run.requests.length, run.requests.some(({ status }) => status === 500)], [500, false]);
    assert.equal(run.triage.verdict, 'likely-app-bug');
    assert.equal(run.triage.evidence.serverErrors, 1);
    for (const route of ['heal', 'repair']) await repair(route, 409);
    assert.equal(calls.mock.callCount(), 0);
  });
}

test('a renamed button stays repairable without a recent app error', async t => {
  const { local, calls } = await workspace(t);
  const old = [{ action: 'click', locator: load }, { action: 'visible', locator: item },
    { action: 'visible', locator: item }, { action: 'click', locator: save }, { action: 'visible', locator: item }];
  for (const [path, steps, consoleErrors] of [
    ['/renamed', missingAfterLoad, 0], ['/http-404', missingAfterLoad, 0],
    ['/console', missingAfterLoad, 1], ['/http-500', old, 0],
  ] as const) {
    const { run, repair } = await local(path, [...steps]);
    assert.equal(run.triage.verdict, 'selector-drift', path);
    assert.equal(run.triage.evidence.consoleErrors, consoleErrors, path);
    assert.doesNotMatch(run.message, /Likely app bug/);
    for (const route of ['heal', 'repair']) {
      const before = calls.mock.callCount();
      assert.equal((await repair(route, 200)).status, 'draft', path);
      assert.equal(calls.mock.callCount(), before + 1, path);
    }
  }
});

test('data rows are classified independently and never recommend proof', async t => {
  const { local } = await workspace(t);
  const { run, repair } = await local('/rows', [
    { action: 'fill', locator: item, value: 'Good', parameter: 'Item' }, { action: 'click', locator: save },
    { action: 'visible', locator: item },
  ], [{ name: 'Good', values: { Item: 'Good' } }, { name: 'Bad', values: { Item: 'Bad' } }, { name: 'Last', values: { Item: 'Good' } }]);
  assert.deepEqual(run.rows.map(row => row.triage.verdict), ['selector-drift', 'likely-app-bug', 'selector-drift']);
  assert.match(run.rows[1].message, /Likely app bug/);
  assert.doesNotMatch(run.rows[1].message, /Request proof/);
  assert.equal((await repair('heal', 200, run.rows[0].trace)).status, 'draft');
  await repair('heal', 409, run.rows[1].trace);
  await repair('repair', 409, run.rows[1].trace);
});

test('one passing data row is not a passing run for the others', async t => {
  const { local } = await workspace(t);
  const check = () => local('/rows', [{ action: 'text', locator: status, value: 'Ready', parameter: 'Status' }],
    [{ name: 'Pass', values: { Status: 'Ready' } }, { name: 'Fail', values: { Status: 'Stopped' } }]);
  await check();
  const { triage } = (await check()).run.rows[1];
  assert.equal(triage.verdict, 'undetermined');
  assert.equal(triage.evidence.planPassed, undefined);
  assert.equal(triage.evidence.locatorPasses, 1);
});

test('a failed assertion uses earlier passing runs of the same plan, when history is available', async t => {
  const { local, app, file } = await workspace(t);
  const check = async () => (await local('/status', [{ action: 'text', locator: status, value: 'Ready' }])).run;
  app.status = 'Stopped';
  const first = await check();
  assert.equal(first.cause, 'assertion did not match');
  assert.equal(first.triage.verdict, 'undetermined');
  assert.deepEqual([first.triage.evidence.planPassed, first.triage.evidence.locatorPasses], [false, 0]);
  app.status = 'Ready';
  const passing = await check();
  assert.equal(passing.passed, true);
  assert.equal(passing.triage, undefined);
  app.status = 'Stopped';
  const regression = await check();
  assert.equal(regression.triage.verdict, 'likely-app-bug');
  assert.equal(regression.triage.evidence.planPassed, true);
  assert.match(regression.message, /passed in an earlier local run/);

  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('DROP TABLE run_events; DROP TABLE locator_memory');
  assert.deepEqual((await check()).triage, { verdict: 'undetermined',
    evidence: { failedStep: 1, serverErrors: 0, pageErrors: 0, consoleErrors: 0 } });
});

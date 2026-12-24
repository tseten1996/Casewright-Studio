import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { PlanLocator } from '../src/plan.js';
import { openProjects } from '../src/projects.js';
import type { runLocal } from '../src/local-runner.js';
import type { runDemo } from '../src/runner.js';
import { makeServer } from '../src/server.js';

const drivers: PlanLocator = { by: 'role', role: 'list', name: 'Drivers' };
const plan = { title: 'Demo', url: '/demo', steps: [{ action: 'visible', locator: drivers }] };
const missing = { passed: false, failedStep: 1, cause: 'target not found', message: 'private' };
const passing = { passed: true, message: 'private' };

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

type Runner = (...args: unknown[]) => Promise<object>;
type Runners = { demo?: Runner; local?: Runner; compare?: Parameters<typeof makeServer>[2]; target?: string };

async function workspace(t: TestContext, { demo, local, compare, target = '' }: Runners = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-memory-'));
  const file = join(folder, 'projects.sqlite');
  const projects = openProjects(file);
  const origin = await listen(t, makeServer(file, target, compare, undefined, undefined, undefined,
    { demo: demo as typeof runDemo, local: local as typeof runLocal }));
  t.after(() => {
    projects.close();
    rmSync(folder, { recursive: true, force: true });
  });
  async function post(path: string, body: object, status = 200) {
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
    return result;
  }
  async function approved(input: object = plan) {
    const { token } = await post('approve', { plan: input, reviewed: true });
    return { plan: input, token, k: 3, target: 'demo' };
  }
  async function health() {
    return (await projects.memory.locatorHealth({})).map(({ route, locator, passes, failures, flips }) =>
      ({ route, name: locator.name, passes, failures, flips }));
  }
  // Make every memory write fail while the rest of the database keeps working.
  function breakMemory() {
    const db = new DatabaseSync(file);
    for (const table of ['locator_memory', 'approved_repairs'])
      db.exec(`CREATE TRIGGER ${table}_full BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'private'); END`);
    db.close();
  }
  return { post, approved, health, memory: projects.memory, breakMemory };
}

test('each completed eval attempt updates locator health', async t => {
  const results = [passing, missing, passing];
  const { post, approved, health } = await workspace(t, { demo: async () => results.shift() });
  assert.equal((await post('eval', await approved())).report.passes, 2);
  assert.deepEqual(await health(), [{ route: '/demo', name: 'Drivers', passes: 2, failures: 1, flips: 2 }]);
});

test('faulty evals and cancelled attempts add nothing', async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  const { post, approved, health } = await workspace(t, { demo: async (_plan, _base, faulty) => {
    if (faulty || ++attempts === 1) return passing;
    started.resolve();
    await finish.promise;
    return missing;
  } });
  const body = await approved();
  await post('eval', { ...body, faulty: true });
  assert.deepEqual(await health(), []);
  const running = post('eval', body);
  await started.promise;
  await post('cancel', body);
  finish.resolve();
  assert.equal((await running).report.cancelled, true);
  assert.deepEqual(await health(), [{ route: '/demo', name: 'Drivers', passes: 1, failures: 0, flips: 0 }]);
});

test('a faulty flag on a local eval does not skip its results, because local runs have no faulty build', async t => {
  const target = 'http://127.0.0.1:4321';
  const { post, approved, health } = await workspace(t, { target, local: async () => passing });
  const body = { ...await approved({ ...plan, url: target }), target: 'local', confirm: true, faulty: true, k: 1 };
  const { confirmation } = await post('local-confirm', body);
  assert.equal((await post('eval', { ...body, confirmation })).report.passes, 1);
  assert.deepEqual(await health(), [{ route: target, name: 'Drivers', passes: 1, failures: 0, flips: 0 }]);
});

test('a comparison records the healthy build only', async t => {
  const { post, approved, health } = await workspace(t, { compare: async (_plan, _base, faulty) => faulty ? missing : passing });
  assert.equal((await post('compare', await approved())).outcome, 'difference');
  assert.deepEqual(await health(), [{ route: '/demo', name: 'Drivers', passes: 1, failures: 0, flips: 0 }]);
});

test('demo runs record the healthy build only', async t => {
  const { post, approved, health } = await workspace(t);
  const body = await approved();
  assert.equal((await post('run', { ...body, faulty: true })).passed, true);
  assert.deepEqual(await health(), []);
  assert.equal((await post('run', body)).passed, true);
  assert.deepEqual(await health(), [{ route: '/demo', name: 'Drivers', passes: 1, failures: 0, flips: 0 }]);
});

test('a memory failure leaves eval and comparison responses unchanged', async t => {
  const { post, approved, health, breakMemory } = await workspace(t, {
    demo: async () => passing, compare: async (_plan, _base, faulty) => faulty ? missing : passing,
  });
  const body = await approved();
  const before = [await post('eval', body), (await post('compare', body)).outcome];
  const recorded = await health();
  assert.equal(recorded[0].passes, 4);
  breakMemory();
  assert.deepEqual([await post('eval', body), (await post('compare', body)).outcome], before);
  assert.deepEqual(await health(), recorded);
});

test('local runs count data rows and only an approved, unedited repair is remembered', async t => {
  const target = await listen(t, createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<label>Item<input></label><button>Store</button>');
  }));
  const { post, approved, health, memory, breakMemory } = await workspace(t, { target });
  const route = target + '/items';
  const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
  const store: PlanLocator = { by: 'role', role: 'button', name: 'Store' };
  const item: PlanLocator = { by: 'label', name: 'Item' };
  async function local(input: object) {
    const body = { ...await approved(input), confirm: true };
    const { confirmation } = await post('local-confirm', body);
    return { ...body, ...await post('local', { ...body, confirmation }) };
  }

  const fill = { action: 'fill', locator: item, value: 'Pear', parameter: 'Item' };
  await local({ title: 'Rows', url: route, steps: [fill, { action: 'value', locator: item, value: 'Pear', parameter: 'Expected' }],
    rows: [{ name: 'Match', values: { Item: 'Pear', Expected: 'Pear' } },
      { name: 'Mismatch', values: { Item: 'Fig', Expected: 'Pear' } }] });
  assert.deepEqual(await health(), [{ route, name: 'Item', passes: 2, failures: 0, flips: 0 }]);

  const broken = { title: 'Save item', url: route, steps: [
    { action: 'fill', locator: item, value: 'Pear' },
    { action: 'click', locator: save },
    { action: 'value', locator: item, value: 'Pear' },
  ] };
  const run = await local(broken);
  assert.equal(run.cause, 'target not found');
  assert.deepEqual(await health(), [
    { route, name: 'Save', passes: 0, failures: 1, flips: 0 },
    { route, name: 'Item', passes: 3, failures: 0, flips: 0 },
  ]);

  const request = { plan: broken, token: run.token, trace: run.trace };
  const heal = () => post('heal', { ...request, adapter: 'mock' });
  const decide = (id: string, decision: string) => post('agent-history/decision', { id, decision });
  const approve = ({ plan, recordId }: { plan: object; recordId: string }) => post('approve', { plan, reviewed: true, recordId });
  const approvals = async () => (await memory.approvedRepairs({ route, before: save })).map(({ after, approvals }) => ({ after, approvals }));

  const pending = await heal();
  await approve(pending);
  const dismissed = await heal();
  await decide(dismissed.recordId, 'discarded');
  await approve(dismissed);
  assert.deepEqual(await approvals(), []);
  // Restore the dismissed candidate so later suggestions can use it again.
  await decide(dismissed.recordId, 'added');
  const edited = await heal();
  await decide(edited.recordId, 'added');
  await approve({ ...edited, plan: { ...edited.plan, title: 'Edited' } });
  await post('approve', { plan: edited.plan, reviewed: false, recordId: edited.recordId }, 400);
  assert.deepEqual(await approvals(), []);

  await approve(edited);
  await approve(edited);
  assert.deepEqual(await approvals(), [{ after: store, approvals: 1 }]);

  const repaired = await post('repair', request);
  await decide(repaired.recordId, 'added');
  await approve(repaired);
  assert.deepEqual(await approvals(), [{ after: store, approvals: 2 }]);

  const last = await heal();
  await decide(last.recordId, 'added');
  breakMemory();
  assert.ok((await approve(last)).token);
  assert.deepEqual(await approvals(), [{ after: store, approvals: 2 }]);
});

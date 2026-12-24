import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenAIResponsesModel } from '@openai/agents-openai';
import { mockProvider } from '../src/mock-provider.js';
import { openProjects } from '../src/projects.js';
import { makeServer } from '../src/server.js';

test('Studio offers only approved trace repairs and requires consent for remote adapters', async t => {
  const local = globalThis.fetch;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const env = process.env;
  process.env = { ...env };
  t.after(() => { process.env = env; });
  process.env.CASEWRIGHT_AGENT_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'fake-key-205';
  async function bind(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  }
  const target = await bind(createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<label>Item<input></label><button>Store</button>');
  }));
  const origin = await bind(makeServer(':memory:', target));
  async function post(path, data, status = 200) {
    const response = await local(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + result.error);
    return result;
  }
  const info = await (await local(origin + '/api/info')).json();
  assert.ok(!JSON.stringify(info).includes('fake-key-205'));
  assert.deepEqual(info.adapters?.map(a => a.id).sort(), ['claude', 'copilot', 'mock', 'openai']);

  const plan = { title: 'Save item', url: target + '/renamed', steps: [
    { action: 'fill', locator: { by: 'label', name: 'Item' }, value: 'Pear' },
    { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
    { action: 'text', locator: { by: 'testId', name: 'saved' }, value: 'Pear' },
  ] };
  const approve = () => post('approve', { plan, reviewed: true });
  const { token } = await approve();
  const input = { plan, token, confirm: true };
  const confirmation = await post('local-confirm', input);
  const run = await post('local', { ...input, ...confirmation });
  assert.equal(run.cause, 'target not found');
  assert.ok(run.trace);
  const request = { plan, token, trace: run.trace, adapter: 'mock' };
  await post('heal', { ...request, token: undefined }, 403);
  await post('heal', { ...request, plan: { ...plan, title: 'Edited' } }, 403);
  for (const change of [{ trace: 'unknown' }, { token: (await approve()).token }]) {
    assert.equal((await post('heal', { ...request, ...change }, 403)).error,
      'Choose a missing target from this approved run.');
  }
  assert.equal((await post('heal', { ...request, adapter: 'nope' }, 400)).error, 'Unknown agent adapter.');
  assert.equal((await post('heal', { ...request, adapter: 'claude' }, 400)).error, 'Agent adapter unavailable.');
  assert.equal((await post('heal', { ...request, adapter: 'openai' }, 403)).error, 'Review the agent request first.');

  const draft = await post('heal', request);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.diff.stepIndex, 1);
  assert.deepEqual(draft.diff.before, plan.steps[1].locator);
  assert.equal(draft.diff.after.name, 'Store');
  const { records } = await post('agent-history', {});
  assert.deepEqual(records.map(record => record.provider), ['mock']);
});

/** @type {import('../src/plan.js').PlanLocator} */
const save = { by: 'role', role: 'button', name: 'Save' };
/** @type {import('../src/plan.js').PlanLocator} */
const store = { by: 'role', role: 'button', name: 'Store' };
/** @type {import('../src/plan.js').PlanLocator} */
const keep = { by: 'role', role: 'button', name: 'Keep' };
/** @type {import('../src/plan.js').PlanLocator} */
const item = { by: 'label', name: 'Item' };

// The remote adapter runs through a spy, so each call is one the provider would have received.
async function repairStudio(t) {
  const env = process.env;
  process.env = { ...env, CASEWRIGHT_AGENT_PROVIDER: 'openai', OPENAI_API_KEY: 'fake-key-288' };
  t.after(() => { process.env = env; });
  const folder = mkdtempSync(join(tmpdir(), 'casewright-repair-'));
  const file = join(folder, 'projects.sqlite');
  const projects = openProjects(file);
  t.after(() => {
    projects.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const calls = t.mock.method(OpenAIResponsesModel.prototype, 'getResponse',
    () => mockProvider({ choice: 0 }).getResponse());
  async function bind(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  }
  const target = await bind(createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<label>Item<input></label><button>Store</button><button>Keep</button>');
  }));

  async function start() {
    const origin = await bind(makeServer(file, target));
    async function post(path, data, status = 200) {
      const response = await fetch(origin + '/api/' + path, {
        method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
        body: JSON.stringify(data),
      });
      const result = await response.json();
      assert.equal(response.status, status, path + ' ' + result.error);
      return result;
    }
    // Run a plan whose first step targets a missing element.
    async function failedRun(path = '/items', step = { action: 'click', locator: save }) {
      const plan = { title: 'Save item', url: target + path, steps: [step, { action: 'visible', locator: item }] };
      const { token } = await post('approve', { plan, reviewed: true });
      const input = { plan, token, confirm: true };
      const run = await post('local', { ...input, ...await post('local-confirm', input) });
      assert.equal(run.cause, 'target not found');
      const request = { plan, token, trace: run.trace, adapter: 'openai', agentProvider: 'openai' };
      return {
        plan, request, suggest: (route, status = 200, consent = true) => post(route, { ...request, consent }, status),
        snapshots: async () => (await fetch(origin + '/api/traces/' + run.trace + '/snapshots')).json(),
      };
    }
    return { post, failedRun, decide: (id, decision) => post('agent-history/decision', { id, decision }) };
  }
  const { memory, history } = projects;
  return {
    start, calls, memory, history, file, route: target + '/items',
    sent: () => JSON.parse(calls.mock.calls.at(-1).arguments[0].input[0].content).candidates,
  };
}

const suggested = ({ status, index, plan }) => ({ status, index, locator: plan.steps[0].locator });

for (const route of ['heal', 'repair']) {
  test('/api/' + route + ' skips rejected candidates until the reviewer restores one', async t => {
    const { start, calls, history, sent } = await repairStudio(t);
    const { failedRun, decide } = await start();
    const { suggest, snapshots } = await failedRun();
    assert.deepEqual((await snapshots()).candidates, [store, keep, item]);

    const first = await suggest(route);
    assert.deepEqual(suggested(first), { status: 'draft', index: 0, locator: store });
    await decide(first.recordId, 'discarded');
    const second = await suggest(route);
    assert.deepEqual(suggested(second), { status: 'draft', index: 1, locator: keep });
    assert.deepEqual(sent(), [{ index: 0, by: 'role', role: 'button' }, { index: 1, by: 'label' }]);
    assert.deepEqual(history.list()[0].proposal, { choice: 1 });

    const other = await failedRun('/other');
    assert.equal((await other.suggest(route)).index, 0, 'another route');
    const sibling = await failedRun('/items', { action: 'click', locator: { ...save, name: 'Submit' } });
    assert.equal((await sibling.suggest(route)).index, 0, 'another failed locator');

    await decide(second.recordId, 'discarded');
    const third = await suggest(route);
    assert.deepEqual(suggested(third), { status: 'draft', index: 2, locator: item });
    await decide(third.recordId, 'discarded');
    const before = calls.mock.callCount();
    assert.deepEqual(await suggest(route), { status: 'unavailable', reason: 'Every candidate was already rejected.' });
    assert.equal(calls.mock.callCount(), before);

    await decide(second.recordId, 'added');
    assert.equal((await suggest(route)).index, 1);
    const restarted = await (await start()).failedRun();
    assert.equal((await restarted.suggest(route)).index, 0);
  });

  test('/api/' + route + ' reuses one approved repair without calling the provider', async t => {
    const { start, calls, memory, history, route: url } = await repairStudio(t);
    const { post, failedRun, decide } = await start();
    const { plan, request, suggest } = await failedRun();
    await memory.recordApprovedRepair({ route: url, before: save, after: keep });

    await suggest(route, 403, false);
    assert.deepEqual(history.list(), []);
    const draft = await suggest(route);
    assert.deepEqual(suggested(draft), { status: 'draft', index: 1, locator: keep });
    assert.deepEqual(draft.plan.steps.slice(1), plan.steps.slice(1));
    assert.equal(calls.mock.callCount(), 0);
    assert.deepEqual(history.list().map(({ id, provider, proposal, accepted }) => ({ id, provider, proposal, accepted })),
      [{ id: draft.recordId, provider: 'memory', proposal: { choice: 1 }, accepted: true }]);
    await post('local-confirm', { plan: draft.plan, token: request.token }, 403);

    await decide(draft.recordId, 'discarded');
    assert.equal((await suggest(route)).index, 0);
    assert.equal(calls.mock.callCount(), 1);
  });

  test('/api/' + route + ' asks the provider when memory has no single usable match', async t => {
    const { start, calls, memory, history, file, route: url } = await repairStudio(t);
    const { suggest } = await (await start()).failedRun();
    const approve = after => memory.recordApprovedRepair({ route: url, before: save, after });
    async function asksProvider(reason) {
      const before = calls.mock.callCount();
      assert.equal((await suggest(route)).index, 0, reason);
      assert.equal(calls.mock.callCount(), before + 1, reason);
      assert.equal(history.list()[0].provider, 'openai', reason);
    }
    await approve({ by: 'label', name: 'Gone' });
    await asksProvider('not on the page');
    await approve(keep);
    await memory.recordOutcomes({ route: url, outcomes: [{ locator: keep, passed: false }] });
    await asksProvider('failing');
    await memory.recordOutcomes({ route: url, outcomes: [{ locator: keep, passed: true }] });
    await approve(item);
    await asksProvider('several matches');

    const db = new DatabaseSync(file);
    t.after(() => db.close());
    db.exec(`DELETE FROM approved_repairs WHERE after_locator LIKE '%Item%';
      UPDATE approved_repairs SET after_locator = '{"by":"css","name":"body"}'`);
    await asksProvider('invalid stored locator');
    db.exec('DROP TABLE approved_repairs');
    await asksProvider('unreadable memory');
  });
}

for (const route of ['heal', 'repair']) {
  test('/api/' + route + ' honors late decisions after 64 newer drafts', async t => {
    const { start } = await repairStudio(t);
    const { failedRun, decide, post } = await start();
    const { suggest } = await failedRun();
    async function newerDrafts() {
      for (let i = 0; i < 64; i++) await suggest(route);
    }
    const first = await suggest(route);
    await decide(first.recordId, 'discarded');
    await newerDrafts();
    await decide(first.recordId, 'added');
    const pending = await suggest(route);
    assert.equal(pending.index, 0, 'late redo');

    await newerDrafts();
    await decide(pending.recordId, 'discarded');
    assert.equal((await suggest(route)).index, 1, 'late dismissal');

    // History ignores decisions after approval, so they must not reject the locator either.
    await decide(pending.recordId, 'added');
    await post('approve', { plan: pending.plan, reviewed: true, recordId: pending.recordId });
    await decide(pending.recordId, 'discarded');
    assert.equal((await suggest(route)).index, 0, 'decision after approval');
  });
}

test('memory never drafts a change to an assertion', async t => {
  const { start, calls, memory, history, route } = await repairStudio(t);
  const { suggest } = await (await start()).failedRun('/items', { action: 'text', locator: save, value: 'Save' });
  await memory.recordApprovedRepair({ route, before: save, after: keep });
  assert.deepEqual(await suggest('heal'),
    { status: 'unavailable', reason: 'Self-healing never changes assertions.' });
  assert.equal(calls.mock.callCount(), 0);
  await suggest('repair');
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(history.list()[0].provider, 'openai');
});

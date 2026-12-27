import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { proofStore } from '../src/proof-store.js';
import { fromPlan, scenarioDigest, type Scenario } from '../src/scenario.js';
import {
  ApprovalRequiredError, browserRunner, RunnerRegistry, runScenario, StaleApprovalError, type ScenarioRunner,
} from '../src/scenario-runner.js';
import { makeServer } from '../src/server.js';
import { traceStore } from '../src/traces.js';
import sample from '../examples/sample.json' with { type: 'json' };

const api: Scenario = {
  format: 'casewright-scenario/v1', kind: 'api',
  payload: { title: 'List orders', url: 'https://example.org/orders', method: 'GET', status: 200 },
};
const approvedDigest = scenarioDigest(api);

function registryWith(run: ScenarioRunner['run'], kind: Scenario['kind'] = 'api') {
  const registry = new RunnerRegistry();
  registry.register({ kind, run });
  return registry;
}

test('unapproved, stale and invalid scenarios never reach a runner', async () => {
  const registry = registryWith(async () => assert.fail('The runner must not start'));
  for (const missing of [undefined, ''])
    await assert.rejects(runScenario(api, { registry, approvedDigest: missing }), ApprovalRequiredError);
  const edited = { ...api, payload: { ...api.payload, status: 500 } };
  await assert.rejects(runScenario(edited, { registry, approvedDigest }), StaleApprovalError);
  await assert.rejects(runScenario({ ...api, approved: true }, { registry, approvedDigest }), /unknown field/);
});

test('an approved scenario runs once and returns a normalized result', async () => {
  const seen: Scenario[] = [];
  const registry = registryWith(async scenario => {
    seen.push(scenario);
    return { passed: false, message: 'Expected 200, received 500.', evidence: { status: 500 } };
  });
  const { startedAt, durationMs, ...result } = await runScenario(api, { registry, approvedDigest });
  assert.deepEqual(seen, [api]);
  assert.ok(Date.parse(startedAt) && Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(result, {
    schema: 'casewright.scenario-run/v1', kind: 'api', scenarioDigest: approvedDigest,
    verdict: 'failed', message: 'Expected 200, received 500.', evidence: { status: 500 },
    scrub: { redactions: {}, flagged: [], reviewRequired: false },
  });
});

test('each kind has at most one runner', async () => {
  const registry = registryWith(async () => ({ passed: true }), 'db');
  assert.throws(() => registry.register({ kind: 'db', run: async () => ({ passed: true }) }), /already registered/);
  await assert.rejects(runScenario(api, { registry, approvedDigest }), /No runner is registered for api/);
});

function untilAborted(signal: AbortSignal) {
  return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

test('the deadline aborts the runner and keeps its partial evidence', async () => {
  const registry = registryWith(async (_, { signal }) => {
    await untilAborted(signal);
    return { passed: true, evidence: { requests: 2 } };
  });
  const result = await runScenario(api, { registry, approvedDigest, timeoutMs: 20 });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.cause, 'timed out');
  assert.equal(result.message, 'The run exceeded its 20 ms deadline.');
  assert.deepEqual(result.evidence, { requests: 2 });
});

test('cancellation aborts the runner, even when it rejects', async () => {
  const controller = new AbortController();
  const registry = registryWith(async (_, { signal }) => {
    controller.abort();
    assert.ok(signal.aborted);
    throw new Error('Runner details');
  });
  const result = await runScenario(api, { registry, approvedDigest, signal: controller.signal });
  assert.equal(result.verdict, 'cancelled');
  assert.equal(result.cause, undefined);
  assert.equal(result.message, 'Run cancelled.');
});

test('a run cancelled before it starts never reaches the runner', async () => {
  const registry = registryWith(async () => assert.fail('The runner must not start'));
  const result = await runScenario(api, { registry, approvedDigest, signal: AbortSignal.abort() });
  assert.equal(result.verdict, 'cancelled');
});

test('a runner that ignores the abort cannot hold the result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>();
  const registry = registryWith(() => {
    started.resolve();
    return new Promise(() => {});
  });
  const run = runScenario(api, { registry, approvedDigest, timeoutMs: 1000 });
  await started.promise;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(3000);
  const result = await run;
  assert.equal(result.cause, 'timed out');
  assert.match(result.message, /did not confirm that it stopped/);
});

test('invalid deadlines are rejected before the runner starts', async () => {
  const registry = registryWith(async () => assert.fail('The runner must not start'));
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 7_200_001])
    await assert.rejects(runScenario(api, { registry, approvedDigest, timeoutMs }), /deadline/);
});

test('runner failures and malformed output become error results', async () => {
  const runs: [ScenarioRunner['run'], RegExp][] = [
    [() => { throw new Error('Could not connect.'); }, /^Could not connect\.$/],
    [async () => ({ passed: 'yes' }) as any, /invalid result/],
    [async () => undefined, /invalid result/],
    [async () => ({ passed: true, evidence: { size: 1n } }), /invalid result/],
  ];
  for (const [run, message] of runs) {
    const result = await runScenario(api, { registry: registryWith(run), approvedDigest });
    assert.equal(result.verdict, 'failed');
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, message);
    assert.deepEqual(result.evidence, {});
  }
});

test('secrets in runner output are scrubbed from messages, keys and evidence', async () => {
  const secret = 'synthetic-secret-value';
  const run = async () => ({
    passed: false, message: 'Rejected ' + secret,
    evidence: { headers: { authorization: 'Bearer abc' }, [secret]: ['x ' + secret], note: 'pin-7' },
  });
  const options = { registry: registryWith(run), approvedDigest, secrets: [secret, 'pin-7'] };
  const result = await runScenario(api, options);
  assert.equal(result.message, 'Rejected [REDACTED]');
  assert.deepEqual(result.evidence, {
    headers: { authorization: '[REDACTED]' }, '[REDACTED]': ['x [REDACTED]'], note: '[REDACTED]',
  });
  assert.deepEqual(result.scrub.redactions, { 'env-secret': 4, 'auth-header': 1 });

  const failing = registryWith(async () => { throw new Error('Login failed for ' + secret); });
  assert.equal((await runScenario(api, { ...options, registry: failing })).message, 'Login failed for [REDACTED]');
});

test('values a browser plan types are scrubbed from its evidence', async () => {
  const scenario = fromPlan({
    title: 'Drivers', url: '/demo', steps: [
      { action: 'fill', locator: { by: 'label', name: 'License number' }, value: 'D225X', parameter: 'license' },
      { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
    ],
    rows: [{ name: 'Long', values: { license: 'License-998877' } }],
  });
  const run = async () => ({ passed: true, evidence: { text: 'Added D225X and License-998877' } });
  const result = await runScenario(scenario, {
    registry: registryWith(run, 'browser'), approvedDigest: scenarioDigest(scenario),
  });
  assert.deepEqual(result.evidence, { text: 'Added [REDACTED] and [REDACTED]' });
});

async function temporaryRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'scenario-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('only scrubbed results are stored, and they are listed with other proof', async t => {
  const root = await temporaryRoot(t);
  const proofs = proofStore(root);
  const secret = 'synthetic-secret-value';
  const registry = registryWith(async () => ({ passed: true, message: secret, evidence: { log: 'x ' + secret } }));
  const { proofId, scrub, ...verdict } = await runScenario(api, { registry, approvedDigest, secrets: [secret], proofs });
  assert.deepEqual(await readdir(join(root, 'proof', proofId)), ['scrub-report.json', 'verdict.json']);
  const [storedVerdict, storedReport] = await Promise.all(['verdict.json', 'scrub-report.json']
    .map(async file => text(await proofs.read(proofId, file))));
  assert.ok(!storedVerdict.includes(secret) && !storedReport.includes(secret));
  assert.deepEqual(JSON.parse(storedVerdict), verdict);
  assert.deepEqual(JSON.parse(storedReport), scrub);
  assert.deepEqual((await proofs.list()).map(({ id, verdict }) => ({ id, verdict })), [{ id: proofId, verdict: 'passed' }]);
});

test('rejected runs store no proof and cancelled runs do', async t => {
  const proofs = proofStore(await temporaryRoot(t));
  const registry = registryWith(async () => ({ passed: true }));
  await assert.rejects(runScenario(api, { registry, approvedDigest: undefined, proofs }), ApprovalRequiredError);
  assert.deepEqual(await proofs.list(), []);
  await runScenario(api, { registry, approvedDigest, proofs, signal: AbortSignal.abort() });
  assert.deepEqual((await proofs.list()).map(item => item.verdict), ['cancelled']);
});

test('the browser runner runs an approved demo plan', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const demoOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const root = await temporaryRoot(t);
  const registry = new RunnerRegistry();
  registry.register(browserRunner({ demoOrigin, traces: traceStore(root) }));
  const scenario = fromPlan(sample);
  const result = await runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
  assert.equal(result.verdict, 'passed', result.message);
  assert.equal(result.evidence.browser, 'Chromium');
  assert.deepEqual(await readdir(join(root, 'traces')), [result.evidence.trace]);
});

test('cancelling stops a local browser run', async t => {
  const requested = Promise.withResolvers<void>();
  const server = createServer(() => requested.resolve()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const appOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const registry = new RunnerRegistry();
  registry.register(browserRunner({ demoOrigin: '', appOrigin }));
  const scenario = fromPlan({ ...sample, url: appOrigin + '/form' });
  const controller = new AbortController();
  const run = runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario), signal: controller.signal });
  await requested.promise;
  controller.abort();
  const result = await run;
  assert.equal(result.verdict, 'cancelled');
  assert.equal(result.message, 'Run cancelled.');
});

test('the browser runner refuses plans it cannot run in full', async () => {
  const registry = new RunnerRegistry();
  registry.register(browserRunner({ demoOrigin: 'http://127.0.0.1:4387' }));
  const cases: [object, RegExp][] = [
    [{ ...sample, url: 'https://example.org/form' }, /configured local application/],
    [{ ...sample, steps: [...sample.steps, { action: 'screenshot', value: 'form.png' }] }, /Screenshot checks/],
    [{ ...sample, steps: [
      { action: 'fill', locator: { by: 'label', name: 'License number' }, value: 'D1', parameter: 'license' }, ...sample.steps,
    ], rows: [{ name: 'Second', values: { license: 'D2' } }] }, /data rows/],
  ];
  for (const [plan, message] of cases) {
    const scenario = fromPlan(plan);
    const result = await runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, message);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { fromPlan, scenarioDigest, type Scenario } from '../src/scenario.js';
import {
  ApprovalRequiredError, RunnerRegistry, runScenario, StaleApprovalError, type ScenarioRunner,
} from '../src/scenario-runner.js';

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

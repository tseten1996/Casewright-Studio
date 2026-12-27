import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { proofStore } from '../src/proof-store.js';
import { fromPlan, scenarioDigest, type Scenario } from '../src/scenario.js';
import {
  ApprovalRequiredError, browserRunner, RunnerRegistry, runScenario, StaleApprovalError, type ScenarioRunner,
  type ScenarioRunResult,
} from '../src/scenario-runner.js';
import { makeServer } from '../src/server.js';
import { traceLimit, traceStore } from '../src/traces.js';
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
  const secret = 'synthetic-private-value';
  const run = async () => ({
    passed: false, message: 'Rejected ' + secret,
    evidence: { headers: { cookie: 'sid=abc' }, [secret]: ['x ' + secret], note: 'pin-7' },
  });
  const options = { registry: registryWith(run), approvedDigest, secrets: [secret, 'pin-7'] };
  const result = await runScenario(api, options);
  assert.equal(result.message, 'Rejected [REDACTED]');
  assert.deepEqual(result.evidence, {
    headers: { cookie: '[REDACTED]' }, '[REDACTED]': ['x [REDACTED]'], note: '[REDACTED]',
  });
  assert.deepEqual(result.scrub.redactions, { 'env-secret': 4, token: 1 });

  const failing = registryWith(async () => { throw new Error('Login failed for ' + secret); });
  assert.equal((await runScenario(api, { ...options, registry: failing })).message, 'Login failed for [REDACTED]');
});

test('short secrets, matching keys and sensitive fields never reach the result or the proof', async t => {
  const proofs = proofStore(await temporaryRoot(t));
  const secrets = ['q7Zpk', 'x9!', '48213', 'evidence', 'passed', 'password'];
  const run = async () => ({
    passed: false, message: 'Sent q7Zpk and x9!.',
    evidence: {
      q7Zpk: 1, log: 'before-x9!-after', nested: [{ 'id-x9!': 'q7Zpkq7Zpk' }], count: 48213,
      password: 'synthetic-only', login: { pin: 1234, passcodes: ['one'], token: null }, step: 2,
      token: { 'synthetic-key': true },
    },
  });
  const { proofId, ...result } = await runScenario(api, { registry: registryWith(run), approvedDigest, secrets, proofs });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.message, 'Sent [REDACTED] and [REDACTED].');
  assert.deepEqual(result.evidence, {
    // Both renamed keys share this name. The later one, password, held the hidden value.
    '[REDACTED]': '[REDACTED]', log: 'before-[REDACTED]-after', nested: [{ 'id-[REDACTED]': '[REDACTED][REDACTED]' }],
    count: '[REDACTED]',
    login: { pin: '[REDACTED]', passcodes: '[REDACTED]', token: null }, step: 2, token: '[REDACTED]',
  });
  assert.deepEqual(result.scrub.redactions, { 'env-secret': 9, token: 4 });
  assert.ok(!JSON.stringify(result).includes('synthetic-'));
  const { evidence } = JSON.parse(await text(await proofs.read(proofId, 'verdict.json')));
  assert.deepEqual(evidence, result.evidence);
});

test('a result that settles after the deadline cannot pass', async () => {
  // Synchronous work keeps the deadline timer from firing before the runner settles.
  const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  const late = registryWith(async () => {
    block();
    return { passed: true, evidence: { requests: 1 } };
  });
  const result = await runScenario(api, { registry: late, approvedDigest, timeoutMs: 5 });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.cause, 'timed out');
  assert.deepEqual(result.evidence, { requests: 1 });

  const controller = new AbortController();
  const cancelled = registryWith(async () => {
    controller.abort();
    block();
    return { passed: true };
  });
  const options = { registry: cancelled, approvedDigest, timeoutMs: 5, signal: controller.signal };
  assert.equal((await runScenario(api, options)).verdict, 'cancelled');
});

test('values a browser plan types are scrubbed from its evidence', async () => {
  const scenario = fromPlan({
    title: 'Drivers', url: '/demo', steps: [
      { action: 'fill', locator: { by: 'label', name: 'License number' }, value: 'D225X', parameter: 'license' },
      { action: 'fill', locator: { by: 'label', name: 'Quantity' }, value: '1' },
      { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
    ],
    rows: [{ name: 'Long', values: { license: 'License-998877' } }],
  });
  const run = async () => ({ passed: true, evidence: { text: 'Added D225X and License-998877', D225X: '1 of 21', failedStep: 1 } });
  const result = await runScenario(scenario, {
    registry: registryWith(run, 'browser'), approvedDigest: scenarioDigest(scenario),
  });
  assert.deepEqual(result.evidence, {
    text: 'Added [REDACTED] and [REDACTED]', '[REDACTED]': '[REDACTED] of 21', failedStep: 1,
  });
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

// Fails instead of waiting forever when a run ends without opening the page.
async function startedBefore(run: Promise<ScenarioRunResult>, requested: Promise<void>) {
  await Promise.race([requested, run.then(({ message }) => assert.fail('The run ended early: ' + message))]);
}

test('cancelling during a trace save neither publishes the trace nor removes older ones', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  for (const url of ['/demo', origin + '/demo']) {
    const root = await temporaryRoot(t);
    const folder = join(root, 'traces');
    await mkdir(folder);
    const older = Array.from({ length: traceLimit }, () => randomUUID() + '.zip').sort();
    for (const name of older) await writeFile(join(folder, name), '');
    const store = traceStore(root);
    const controller = new AbortController();
    let saves = 0;
    const save: typeof store.save = (...args) => {
      saves++;
      const saving = store.save(...args);
      controller.abort();
      return saving;
    };
    const registry = new RunnerRegistry();
    registry.register(browserRunner({ demoOrigin: origin, appOrigin: origin, traces: { save } }));
    const scenario = fromPlan({ ...sample, url });
    const result = await runScenario(scenario, {
      registry, approvedDigest: scenarioDigest(scenario), signal: controller.signal,
    });
    assert.equal(saves, 1);
    assert.equal(result.message, 'Run cancelled.');
    assert.equal(result.evidence.trace, null);
    assert.deepEqual((await readdir(folder)).sort(), older);
  }
});

test('cancellation and the deadline stop the demo during startup and page load', async t => {
  let requests = 0;
  const requested = Promise.withResolvers<void>();
  // The page never loads, so a run that starts can only end by being stopped.
  const server = createServer(() => {
    requests++;
    requested.resolve();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  let saves = 0;
  const save = async () => String(++saves);
  const demoOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const registry = new RunnerRegistry();
  registry.register(browserRunner({ demoOrigin, traces: { save } }));
  const scenario = fromPlan(sample);
  const options = { registry, approvedDigest: scenarioDigest(scenario) };

  const starting = new AbortController();
  const [cancelled, expired] = await Promise.all([
    runScenario(scenario, { ...options, signal: starting.signal }),
    runScenario(scenario, { ...options, timeoutMs: 100 }),
    delay(10).then(() => starting.abort()),
  ]);
  assert.equal(cancelled.message, 'Run cancelled.');
  assert.equal(expired.message, 'The run exceeded its 100 ms deadline.');
  // A whole demo run takes about a second, so a surviving one would send its first request here.
  await delay(3000);
  assert.equal(requests, 0);

  const loading = new AbortController();
  const run = runScenario(scenario, { ...options, signal: loading.signal });
  await startedBefore(run, requested.promise);
  loading.abort();
  assert.equal((await run).message, 'Run cancelled.');
  // The browser exits when its parent is killed.
  const connections = promisify(server.getConnections.bind(server));
  for (let wait = 0; wait < 250 && await connections(); wait++) await delay(20);
  assert.equal(await connections(), 0);
  assert.equal(saves, 0);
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
  await startedBefore(run, requested.promise);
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

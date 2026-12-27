import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { connect, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { fromPlan, scenarioDigest, type Scenario } from '../src/scenario.js';
import {
  ApprovalRequiredError, browserRunner, RunnerRegistry, StaleApprovalError, type ScenarioRunner,
} from '../src/scenario-runner.js';
import { makeServer } from '../src/server.js';
import { traceStore } from '../src/traces.js';
import { runParallelJobs, WorkerPool, type JobSpec } from '../src/worker-pool.js';
import sample from '../examples/sample.json' with { type: 'json' };

function job(id: string, extra: Partial<JobSpec> = {}): JobSpec {
  const scenario: Scenario = {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Check ' + id, url: 'https://example.org/orders', method: 'GET', status: 200 },
  };
  return { id, scenario, approvedDigest: scenarioDigest(scenario), ...extra };
}

function registryWith(run: ScenarioRunner['run']) {
  const registry = new RunnerRegistry();
  registry.register({ kind: 'api', run });
  return registry;
}

async function poolOptions(t: TestContext, run: ScenarioRunner['run'], maxConcurrency = 2) {
  const artifactRoot = await mkdtemp(join(tmpdir(), 'worker-pool-'));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  return { maxConcurrency, artifactRoot, registryFor: () => registryWith(run) };
}

const title = (scenario: Scenario) => scenario.payload.title;

test('jobs run in parallel up to maxConcurrency and keep their submitted order', async t => {
  let active = 0, peak = 0;
  const full = Promise.withResolvers<void>();
  const options = await poolOptions(t, async scenario => {
    peak = Math.max(peak, ++active);
    if (active === 3) full.resolve();
    await full.promise;
    // Later jobs finish first, so the order cannot come from completion.
    for (let left = 40 - 5 * Number(title(scenario).at(-1)); left > 0; left--) await turn();
    active--;
    return { passed: title(scenario) !== 'Check j2', message: title(scenario) };
  }, 3);
  const ids = Array.from({ length: 8 }, (_, index) => 'j' + index);
  const { results, totals } = await runParallelJobs(ids.map(id => job(id)), options);
  assert.equal(peak, 3);
  assert.deepEqual(results.map(({ id, run }) => [id, run.message]), ids.map(id => [id, 'Check ' + id]));
  assert.deepEqual([totals.passed, totals.failed, totals.cancelled], [7, 1, 0]);
  assert.equal(totals.durationMs, results.reduce((sum, { run }) => sum + run.durationMs, 0));
  assert.ok(totals.elapsedMs >= 0);
});

test('one unapproved, stale or invalid job stops the whole batch before any runner starts', async t => {
  let started = 0;
  const options = await poolOptions(t, async () => ({ passed: !!++started }));
  const other = job('other').approvedDigest;
  const rejected: [unknown, RegExp | (new () => Error)][] = [
    [job('bad', { approvedDigest: undefined }), ApprovalRequiredError],
    [job('bad', { approvedDigest: other }), StaleApprovalError],
    [job('bad', { scenario: { kind: 'api' } }), /Scenario/],
    [job('../bad'), /Job ID/],
    [job('BAD'), /Job ID/],
    [job('bad', { timeoutMs: 0 }), /deadline/],
    [job('bad', { timeoutMs: 7_200_001 }), /deadline/],
    // Nothing in a job can turn on remote execution.
    [{ ...job('bad'), remote: 'https://worker.example' }, /unknown field/],
  ];
  for (const [bad, error] of rejected)
    await assert.rejects(runParallelJobs([job('good'), bad as JobSpec], options), error);
  await turn();
  assert.equal(started, 0);
});

test('the concurrency limit must be a whole number from 1 to 8', async t => {
  const options = await poolOptions(t, async () => ({ passed: true }));
  for (const maxConcurrency of [0, -1, 1.5, NaN, Infinity, 9])
    assert.throws(() => new WorkerPool({ ...options, maxConcurrency }), /from 1 to 8/);
});

function untilAborted(signal: AbortSignal) {
  return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

test('cancelling the pool aborts every active worker and starts nothing else', async t => {
  const bothStarted = Promise.withResolvers<void>();
  const started: string[] = [], aborted: string[] = [];
  const options = await poolOptions(t, async (scenario, { signal }) => {
    if (started.push(title(scenario)) === 2) bothStarted.resolve();
    await untilAborted(signal);
    aborted.push(title(scenario));
    return { passed: true };
  });
  const controller = new AbortController();
  const run = runParallelJobs([job('a'), job('b'), job('c')], { ...options, signal: controller.signal });
  await bothStarted.promise;
  controller.abort();
  const { results, totals } = await run;
  // Each job creates its folder first, so either one can start before the other.
  assert.deepEqual(started.sort(), ['Check a', 'Check b']);
  assert.deepEqual(aborted.sort(), started);
  assert.deepEqual(results.map(({ run }) => run.verdict), ['cancelled', 'cancelled', 'cancelled']);
  assert.equal(totals.cancelled, 3);

  const late = await runParallelJobs([job('d')], { ...options, signal: controller.signal });
  assert.equal(late.results[0].run.verdict, 'cancelled');
  assert.equal(started.length, 2);
});

test('a job stopped while its folder and runner are being set up never reaches the runner', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started = 0;
  const run = async () => ({ passed: true, evidence: { usage: { costUsd: ++started } } });
  const options = await poolOptions(t, run, 1);

  const early = new AbortController();
  const cancelled = runParallelJobs([job('early')], { ...options, signal: early.signal });
  queueMicrotask(() => early.abort());

  const late = new AbortController();
  const stopLate = (stop: () => void) => () => {
    stop();
    return registryWith(run);
  };
  const batches = await Promise.all([
    cancelled,
    runParallelJobs([job('late')], { ...options, signal: late.signal, registryFor: stopLate(() => late.abort()) }),
    runParallelJobs([job('expired', { timeoutMs: 1000 })], { ...options, registryFor: stopLate(() => t.mock.timers.tick(1000)) }),
  ]);
  assert.equal(started, 0);
  assert.deepEqual(batches.map(({ results: [{ run }] }) => [run.verdict, run.cause]),
    [['cancelled', undefined], ['cancelled', undefined], ['failed', 'timed out']]);
  for (const { totals } of batches) assert.deepEqual([totals.costUsd, totals.unmetered], [0, 0]);
});

test('setup that blocks past the deadline never reaches the runner', async t => {
  let started = 0;
  const run = async () => ({ passed: true, evidence: { usage: { costUsd: ++started } } });
  const { results, totals } = await runParallelJobs([job('late', { timeoutMs: 50 })], {
    ...await poolOptions(t, run),
    registryFor() {
      // Synchronous work keeps the deadline timer from firing before setup ends.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      return registryWith(run);
    },
  });
  assert.equal(started, 0);
  assert.deepEqual([results[0].run.verdict, results[0].run.cause], ['failed', 'timed out']);
  assert.deepEqual([totals.costUsd, totals.unmetered], [0, 0]);
});

test('one job can be cancelled without stopping the others', async t => {
  const started: string[] = [];
  const finish = Promise.withResolvers<void>();
  const pool = new WorkerPool(await poolOptions(t, async scenario => {
    started.push(title(scenario));
    await finish.promise;
    return { passed: true };
  }, 1));
  const [first, second, third] = ['first', 'second', 'third'].map(id => pool.submit(job(id)));
  pool.cancel('second');
  // A waiting job settles at once, while the first still holds the only worker.
  assert.equal((await second).run.verdict, 'cancelled');
  finish.resolve();
  assert.deepEqual([(await first).run.verdict, (await third).run.verdict], ['passed', 'passed']);
  assert.deepEqual(started, ['Check first', 'Check third']);
});

test('a deadline starts with its own job and does not stop the others', async t => {
  const options = await poolOptions(t, async (scenario, { signal }) => {
    if (title(scenario) === 'Check slow') await untilAborted(signal);
    return { passed: true };
  }, 1);
  // The short deadline would already have passed if it counted time in the queue.
  const { results } = await runParallelJobs([job('slow', { timeoutMs: 600 }), job('quick', { timeoutMs: 500 })], options);
  assert.deepEqual(results.map(({ run }) => [run.verdict, run.cause]), [['failed', 'timed out'], ['passed', undefined]]);
});

test('a runner that ignores its deadline keeps its worker until it really stops', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runners = Object.fromEntries(['stuck', 'a', 'b'].map(id =>
    ['Check ' + id, { started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() }]));
  const started: string[] = [];
  const pool = new WorkerPool(await poolOptions(t, async scenario => {
    started.push(title(scenario));
    runners[title(scenario)].started.resolve();
    await runners[title(scenario)].finish.promise;
    return { passed: true };
  }));
  const abandoned = pool.submit(job('stuck', { timeoutMs: 1000 }));
  await runners['Check stuck'].started.promise;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(3000);
  assert.match((await abandoned).run.message, /did not confirm that it stopped/);

  const rest = [pool.submit(job('a')), pool.submit(job('b'))];
  await runners['Check a'].started.promise;
  for (let left = 50; left > 0; left--) await turn();
  assert.deepEqual(started, ['Check stuck', 'Check a']);
  // The second job takes over the worker as soon as the stuck runner stops, while the first still runs.
  runners['Check stuck'].finish.resolve();
  await runners['Check b'].started.promise;
  runners['Check a'].finish.resolve();
  runners['Check b'].finish.resolve();
  assert.deepEqual((await Promise.all(rest)).map(({ run }) => run.verdict), ['passed', 'passed']);
});

test('waiting jobs are cancelled when every worker is held by a runner that will not stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = Promise.withResolvers<void>();
  let started = 0;
  const run = runParallelJobs([job('stuck', { timeoutMs: 1000 }), job('waiting')], await poolOptions(t, () => {
    started++;
    stuck.resolve();
    return new Promise(() => {});
  }, 1));
  await stuck.promise;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(3000);
  const { results } = await run;
  assert.deepEqual(results.map(({ run }) => run.verdict), ['failed', 'cancelled']);
  assert.equal(started, 1);
});

test('submitting the same job again runs it once, and reusing its ID for other work is refused', async t => {
  let runs = 0;
  const options = await poolOptions(t, async () => ({ passed: true, evidence: { run: ++runs, usage: { costUsd: 0.5 } } }));
  const pool = new WorkerPool(options);
  const first = pool.submit(job('same'));
  assert.equal(pool.submit(job('same')), first);
  await first;
  assert.equal(pool.submit(job('same')), first);
  assert.equal(runs, 1);
  const other = job('other');
  for (const changed of [{ scenario: other.scenario, approvedDigest: other.approvedDigest }, { timeoutMs: 5 }])
    assert.throws(() => pool.submit(job('same', changed)), /already used/);
  // An earlier result does not stand in for a missing approval.
  assert.throws(() => pool.submit(job('same', { approvedDigest: undefined })), ApprovalRequiredError);

  const batch = await poolOptions(t, options.registryFor().get('api').run);
  const { results, totals } = await runParallelJobs([job('same'), job('same')], batch);
  assert.equal(runs, 2);
  assert.deepEqual([results.length, totals.passed, totals.costUsd], [1, 1, 0.5]);
});

test('totals add reported costs and count the runs that reported none', async t => {
  const usage: Record<string, unknown> = {
    'Check a': { costUsd: 0.25 }, 'Check b': { costUsd: 0.5 }, 'Check c': undefined,
    'Check d': { costUsd: -1 }, 'Check e': { costUsd: 'free' }, 'Check f': { costUsd: 0 },
  };
  const options = await poolOptions(t, async scenario =>
    ({ passed: title(scenario) !== 'Check b', evidence: { usage: usage[title(scenario)] } }));
  const { results, totals } = await runParallelJobs(['a', 'b', 'c', 'd', 'e', 'f'].map(id => job(id)), options);
  assert.deepEqual(results.map(({ costUsd }) => costUsd), [0.25, 0.5, null, null, null, 0]);
  assert.equal(totals.costUsd, 0.75);
  assert.equal(totals.unmetered, 3);

  const idle = await runParallelJobs([job('a')], { ...options, signal: AbortSignal.abort() });
  assert.deepEqual([idle.totals.costUsd, idle.totals.unmetered], [0, 0]);
});

test('each job writes to its own folder, named after its ID', async t => {
  const options = await poolOptions(t, async () => ({ passed: true }));
  const registryFor = (artifactDir: string) => registryWith(async scenario => {
    await writeFile(join(artifactDir, 'log.txt'), title(scenario), { flag: 'wx' });
    return { passed: true };
  });
  const { results } = await runParallelJobs([job('a'), job('b')], { ...options, registryFor });
  for (const { id, artifactDir, run } of results) {
    assert.equal(run.verdict, 'passed', run.message);
    assert.equal(artifactDir, join(options.artifactRoot, 'job-' + id));
    assert.equal(await readFile(join(artifactDir, 'log.txt'), 'utf8'), 'Check ' + id);
    if (process.platform !== 'win32') assert.equal((await stat(artifactDir)).mode & 0o777, 0o700);
  }

  // A second pool must not mix its files with those of an earlier run.
  const again = await runParallelJobs([job('a')], { ...options, registryFor });
  assert.equal(again.results[0].run.cause, 'runner error');
  assert.match(again.results[0].run.message, /^Could not create a new artifact folder/);
  assert.equal(again.results[0].run.verdict, 'failed');
  // No runner started, so the cost is known to be zero.
  assert.deepEqual([again.results[0].costUsd, again.totals.unmetered], [0, 0]);
  assert.equal(await readFile(join(options.artifactRoot, 'job-a', 'log.txt'), 'utf8'), 'Check a');
});

test('approved demo scenarios run in parallel browsers with separate traces', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const demoOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const scenario = fromPlan(sample);
  const approvedDigest = scenarioDigest(scenario);
  const { results, totals } = await runParallelJobs(['one', 'two'].map(id => ({ id, scenario, approvedDigest })), {
    ...await poolOptions(t, async () => ({ passed: true })),
    registryFor(artifactDir) {
      const registry = new RunnerRegistry();
      registry.register(browserRunner({ demoOrigin, traces: traceStore(artifactDir) }));
      return registry;
    },
  });
  assert.equal(totals.passed, 2, results.map(({ run }) => run.message).join(' '));
  for (const { artifactDir, run } of results)
    assert.deepEqual(await readdir(join(artifactDir, 'traces')), [run.evidence.trace]);
});

test('Studio still listens only on 127.0.0.1 by default', async t => {
  const studio = fork(new URL('../src/server.js', import.meta.url), [], {
    env: { ...process.env, PORT: '0', CASEWRIGHT_DB: ':memory:' }, execArgv: [], silent: true,
  });
  t.after(() => studio.kill());
  let output = '';
  for await (const chunk of studio.stdout) {
    output += chunk;
    if (/http:\S+:\d+\n/.test(output)) break;
  }
  const port = Number(/http:\/\/127\.0\.0\.1:(\d+)\n/.exec(output)[1]);
  const reachable = async (host: string) => {
    const socket = connect({ host, port, timeout: 1000 });
    try {
      return await Promise.race([once(socket, 'connect').then(() => true), once(socket, 'timeout').then(() => false)]);
    } catch {
      return false;
    } finally {
      socket.destroy();
    }
  };
  assert.equal(await reachable('127.0.0.1'), true);
  const others = Object.values(networkInterfaces()).flat().map(({ address }) => address)
    .filter(address => address !== '127.0.0.1' && !address.startsWith('fe80:'));
  assert.deepEqual(await Promise.all(others.map(reachable)), others.map(() => false));
});

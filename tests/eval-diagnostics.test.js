import assert from 'node:assert/strict';
import test from 'node:test';
import { runEval } from '../src/eval.js';

function evaluate(results) {
  return runEval(results.length, async n => results[n - 1], new AbortController().signal);
}

test('only failures contribute sanitized causes and positive step counts', async () => {
  const report = await evaluate([
    { passed: false, cause: 'timed out', failedStep: 2 },
    { passed: false, cause: 'bogus', failedStep: 2 },
    { passed: false, cause: 'timed out', failedStep: 4 },
    { passed: false, failedStep: 0 },
    { passed: true, cause: 'timed out', failedStep: 4 },
  ]);
  assert.deepEqual(report.causes, { 'timed out': 2, unknown: 2 });
  assert.deepEqual(report.failedSteps, { 2: 2, 4: 1 });
});

test('slow attempts exceed twice the median of reported durations', async () => {
  const slow = async samples => (await evaluate(samples.map(durationMs => ({
    passed: true, durationMs,
  })))).slowAttempts;
  assert.deepEqual(await slow([100, 110, 400]), [3]);
  assert.deepEqual(await slow([undefined, 100, 110, 220]), []);
  assert.deepEqual(await slow([100, undefined]), []);
  assert.deepEqual(await slow([undefined]), []);
});

test('HTTP errors count integer statuses in the first 500 requests without leaking details', async () => {
  const request = status => ({ method: 'PRIVATE', path: '/secret-path', step: null, status });
  const report = await evaluate([
    { passed: false, message: 'secret message', requests: [200, 404, 500, null, 302].map(request) },
    { passed: true, requests: ['500', 400.5, ...Array(498).fill(200), 400].map(request) },
  ]);
  assert.deepEqual(report.httpErrors, { attempts: 1, responses: 2 });
  assert.deepEqual(report.attempts.map(a => a.httpErrors), [2, 0]);
  assert.doesNotMatch(JSON.stringify(report), /requests|secret-path|PRIVATE|secret message/);
});

test('page errors accept only non-negative safe integers', async () => {
  const report = await evaluate([
    { passed: true, pageErrors: 3 }, { passed: false },
    ...[-1, 'x', 1.5, Number.MAX_SAFE_INTEGER + 1].map(pageErrors => ({ passed: false, pageErrors })),
  ]);
  assert.deepEqual(report.pageErrors, { attempts: 1, total: 3 });
  assert.deepEqual(report.attempts.map(a => a.pageErrors), [3, 0, 0, 0, 0, 0]);
});

test('serialized diagnostics include zero counts and only finished attempts after cancellation', async () => {
  const controller = new AbortController();
  const report = await runEval(3, async n => {
    if (n === 1) return { passed: true };
    controller.abort();
    throw new Error('cancelled');
  }, controller.signal);
  const saved = JSON.parse(JSON.stringify(report));
  assert.equal(saved.cancelled, true);
  assert.deepEqual(saved.attempts, [{ attempt: 1, passed: true, httpErrors: 0, pageErrors: 0 }]);
  assert.deepEqual(saved.causes, {});
  assert.deepEqual(saved.failedSteps, {});
  assert.deepEqual(saved.slowAttempts, []);
  assert.deepEqual(saved.httpErrors, { attempts: 0, responses: 0 });
  assert.deepEqual(saved.pageErrors, { attempts: 0, total: 0 });
});

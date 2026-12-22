import assert from 'node:assert/strict';
import test from 'node:test';
import { runEval, validateK } from '../src/eval.js';

test('k must be an integer from 1 through 10 without coercion', () => {
  assert.equal(validateK(1), 1);
  assert.equal(validateK(10), 10);
  for (const value of [0, -1, 11, 1.5, NaN, Infinity, '2', true, null, undefined, {}])
    assert.throws(() => validateK(value), RangeError);
});

test('all attempts run sequentially even after a pass', async () => {
  const { signal } = new AbortController();
  const events = [];
  const report = await runEval(2, async (attempt, received) => {
    assert.equal(received, signal);
    events.push('start ' + attempt);
    await Promise.resolve();
    events.push('end ' + attempt);
    return { passed: true };
  }, signal);
  assert.deepEqual(events, ['start 1', 'end 1', 'start 2', 'end 2']);
  assert.deepEqual(report, {
    k: 2, attempts: [{ attempt: 1, passed: true }, { attempt: 2, passed: true }],
    passes: 2, failures: 0, passRate: 1, passAtK: true, allPassed: true,
    flaky: false, durationMs: null, cancelled: false,
  });
});

test('only the last attempt passes, making pass@k true and the plan flaky', async () => {
  const report = await runEval(3, async n => ({ passed: n === 3 }), new AbortController().signal);
  assert.equal(report.passes, 1);
  assert.equal(report.failures, 2);
  assert.equal(report.passRate, 1 / 3);
  assert.equal(report.passAtK, true);
  assert.equal(report.allPassed, false);
  assert.equal(report.flaky, true);
});

test('all failures retain only validated steps and fixed causes', async () => {
  const causes = ['target not found', 'target not unique', 'assertion did not match',
    'timed out', 'blocked network request', 'unknown'];
  const report = await runEval(7, async n => ({
    passed: false, failedStep: n === 7 ? -1 : n, cause: causes[n - 1] ?? 'private output',
    message: 'private', trace: 'private', requests: ['private'], screenshot: 'private',
  }), new AbortController().signal);
  assert.equal(report.passAtK, false);
  assert.equal(report.flaky, false);
  assert.equal(report.failures, 7);
  assert.deepEqual(report.attempts, [
    ...causes.map((cause, i) => ({ attempt: i + 1, passed: false, failedStep: i + 1, cause })),
    { attempt: 7, passed: false, cause: 'unknown' },
  ]);
});

test('runner exceptions become unknown failures and evaluation continues', async () => {
  const report = await runEval(2, async n => {
    if (n === 1) throw new Error('private');
    return { passed: true };
  }, new AbortController().signal);
  assert.deepEqual(report.attempts, [
    { attempt: 1, passed: false, cause: 'unknown' }, { attempt: 2, passed: true },
  ]);
});

test('cancellation between attempts counts only the completed result', async () => {
  const controller = new AbortController();
  let calls = 0;
  const report = await runEval(3, async () => {
    calls++;
    controller.abort();
    return { passed: true };
  }, controller.signal);
  assert.equal(calls, 1);
  assert.equal(report.cancelled, true);
  assert.equal(report.passes, 1);
  assert.equal(report.failures, 0);
  assert.equal(report.passRate, 1);
});

test('an aborted runner that throws contributes no attempt', async () => {
  const controller = new AbortController();
  const report = await runEval(2, async () => {
    controller.abort();
    throw new Error('cancelled');
  }, controller.signal);
  assert.deepEqual(report, {
    k: 2, attempts: [], passes: 0, failures: 0, passRate: 0,
    passAtK: false, allPassed: false, flaky: false, durationMs: null, cancelled: true,
  });
});

test('duration statistics include zero and skip missing or invalid samples', async () => {
  const samples = [20, undefined, 0, 4, 8, -1, Infinity, NaN];
  const evaluate = k => runEval(k, async n => ({
    passed: n !== 3, durationMs: samples[n - 1],
  }), new AbortController().signal);
  const report = await evaluate(8);
  assert.deepEqual(report.durationMs, { min: 0, median: 6, max: 20, mean: 8 });
  assert.deepEqual(report.attempts.map(a => a.durationMs),
    [20, undefined, 0, 4, 8, undefined, undefined, undefined]);
  assert.deepEqual((await evaluate(4)).durationMs, { min: 0, median: 4, max: 20, mean: 8 });
});

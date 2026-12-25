import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as metrics from './metrics';

test('pass@k counts evaluations with at least one pass', () => {
  const pass = { passAtK: true };
  const fail = { passAtK: false };
  assert.equal(metrics.passAtKRate([]), 0);
  assert.equal(metrics.passAtKRate([pass, pass]), 1);
  assert.equal(metrics.passAtKRate([fail, fail]), 0);
  assert.equal(metrics.passAtKRate([pass, fail, pass]), 2 / 3);
});

test('rolling flaky share uses the available prefix and drops expired results', () => {
  const rows = [true, false, false, true].map(flaky => ({ flaky }));
  assert.deepEqual(metrics.rollingFlakyRate([], 2), []);
  assert.deepEqual(metrics.rollingFlakyRate(rows, 2), [1, 0.5, 0, 0.5]);
  assert.deepEqual(metrics.rollingFlakyRate(rows, 1), [1, 0, 0, 1]);
  assert.deepEqual(metrics.rollingFlakyRate(rows, 5), [1, 0.5, 1 / 3, 0.5]);
  assert.throws(() => metrics.rollingFlakyRate(rows, 0), RangeError);
});

test('plan groups preserve order and separate identical labels by digest', () => {
  const first = { planDigest: 'a', label: 'demo' };
  const second = { planDigest: 'b', label: 'demo' };
  const last = { planDigest: 'a', label: null };
  assert.equal(metrics.groupByPlan([]).size, 0);
  assert.deepEqual([...metrics.groupByPlan([first, second, last])], [
    ['a', [first, last]], ['b', [second]],
  ]);
});

test('pass counts keep the exact fraction beside the rounded rate', () => {
  assert.equal(metrics.passCount({ passes: 1, failures: 2, passRate: 1 / 3 }), '1 of 3 completed attempts passed (33%)');
  assert.equal(metrics.passCount({ passes: 199, failures: 1, passRate: 0.995 }), '199 of 200 completed attempts passed (100%)');
  assert.equal(metrics.passCount({ passes: 0, failures: 0, passRate: 0 }), 'no completed attempts');
});

const row = (passAtK: boolean, flaky: boolean, causes: Record<string, number> = {}) => ({ passAtK, flaky, causes });

test('health has no verdict without evaluations', () => {
  assert.equal(metrics.evalHealth([]), null);
});

test('health separates a clean pass from a pass with flaky evaluations', () => {
  assert.deepEqual(metrics.evalHealth([row(true, false), row(true, false)]),
    { status: 'passed', met: 2, flaky: 0, total: 2, topCause: undefined });
  assert.deepEqual(metrics.evalHealth([row(true, false), row(true, true, { 'timed out': 1 })]),
    { status: 'flaky', met: 2, flaky: 1, total: 2, topCause: { cause: 'timed out', count: 1 } });
});

test('health reports misses and counts failed attempts, not evaluations, by cause', () => {
  const rows = [row(true, true, { 'timed out': 1 }), row(false, false, { unknown: 3 }), row(true, true, { 'timed out': 1 })];
  assert.deepEqual(metrics.evalHealth(rows),
    { status: 'missed', met: 2, flaky: 2, total: 3, topCause: { cause: 'unknown', count: 3 } });
});

test('health names no cause when none is recorded', () => {
  assert.equal(metrics.evalHealth([row(false, false)])?.topCause, undefined);
  assert.equal(metrics.evalHealth([row(false, false, { unknown: 0 })])?.topCause, undefined);
});

test('tied causes keep the existing order, with unexpected names after known ones', () => {
  const health = metrics.evalHealth([row(false, false, { '<b>new</b>': 2, 'timed out': 2, 'target not found': 2 })]);
  assert.deepEqual(health?.topCause, { cause: 'target not found', count: 2 });
});

test('cause totals include unexpected names, even those of object members', () => {
  const totals = metrics.causeTotals([row(false, false, { constructor: 4 }), row(false, false, { unknown: 1 })]);
  assert.deepEqual(totals.map(({ cause }) => cause), [...metrics.knownCauses, 'constructor']);
  assert.deepEqual(totals.filter(({ count }) => count), [{ cause: 'unknown', count: 1 }, { cause: 'constructor', count: 4 }]);
});

test('an outcome is flaky first, then a pass or a fail', () => {
  assert.equal(metrics.outcome({ passAtK: true, flaky: false }), 'pass');
  assert.equal(metrics.outcome({ passAtK: true, flaky: true }), 'flaky');
  assert.equal(metrics.outcome({ passAtK: false, flaky: true }), 'flaky');
  assert.equal(metrics.outcome({ passAtK: false, flaky: false }), 'fail');
});

test('pull markers use the first evaluation of each valid number', () => {
  const rows = (pulls: unknown[]) => pulls.map((pull, i) => ({ created: `2026-01-0${i + 1}`, pull: pull as number }));
  assert.deepEqual(metrics.pullMarkers([]), []);
  assert.deepEqual(metrics.pullMarkers([{ created: '2026-01-01' }]), []);
  assert.deepEqual(metrics.pullMarkers(rows([0, -1, 1.5, NaN, '42', null, 2 ** 53, { number: 42 }])), []);
  assert.deepEqual(metrics.pullMarkers(rows([undefined, 42, 42, 41, 42])), [
    { pull: 42, created: '2026-01-02', index: 1 }, { pull: 41, created: '2026-01-04', index: 3 },
  ]);
});

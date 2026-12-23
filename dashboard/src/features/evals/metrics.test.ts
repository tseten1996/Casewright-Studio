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

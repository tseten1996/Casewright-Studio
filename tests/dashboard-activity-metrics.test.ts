import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketByDay, topCauses } from '../dashboard/src/features/activity/metrics.js';

test('runs are counted by UTC day in chronological order', () => {
  assert.deepEqual(bucketByDay([]), []);
  assert.deepEqual(bucketByDay([
    { created: '2026-01-02T12:00:00.000Z', passed: true },
    { created: '2026-01-02T00:00:00.000Z', passed: false },
    { created: '2026-01-01T23:59:59.999Z', passed: true },
  ]), [
    { day: '2026-01-01', passed: 1, failed: 0 },
    { day: '2026-01-02', passed: 1, failed: 1 },
  ]);
});

test('top causes count failures only, including missing causes, and limit the ranking', () => {
  const failed = { passed: false, cause: 'timed out' };
  const runs = [failed, { passed: true, cause: 'other' }, { passed: false }, failed];
  assert.deepEqual(topCauses(runs, 2), [{ label: 'timed out', count: 2 }, { label: 'unknown', count: 1 }]);
  assert.deepEqual(topCauses(runs, 1), [{ label: 'timed out', count: 2 }]);
  assert.deepEqual(topCauses([], 5), []);
});

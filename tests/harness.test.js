import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../examples/sample.json' with { type: 'json' };
import { compareBuilds } from '../src/harness.js';

for (const [healthy, faulty, outcome] of [
  [false, false, 'baseline'],
  [false, true, 'baseline'],
  [true, false, 'difference'],
  [true, true, 'missed'],
]) {
  test(`healthy=${healthy}, faulty=${faulty} yields ${outcome}`, async () => {
    const calls = [];
    const result = await compareBuilds(sample, 'local', async (plan, base, bad) => {
      assert.equal(plan, sample);
      assert.equal(base, 'local');
      calls.push(bad);
      return { passed: bad ? faulty : healthy };
    });
    assert.deepEqual(calls, [false, true]);
    assert.equal(result.outcome, outcome);
    assert.ok(!result.suggestion);
  });
}

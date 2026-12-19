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

test('only the truncated sample offers the exact missing assertion', async () => {
  const plan = { ...sample, steps: sample.steps.slice(0, -1) };
  const passed = async () => ({ passed: true });
  const result = await compareBuilds(plan, 'local', passed);
  assert.deepEqual(result.suggestion, sample.steps.at(-1));
  assert.match(result.advice, /invalid driver/);
  const fill = { action: 'fill', locator: { by: 'label', name: 'License number' }, value: 'ABC' };
  for (const steps of [plan.steps.slice(1), [fill, ...plan.steps]]) {
    const neutral = await compareBuilds({ ...plan, steps }, 'local', passed);
    assert.equal(neutral.advice, 'Both demo builds passed.');
    assert.equal(neutral.suggestion, null);
  }
});

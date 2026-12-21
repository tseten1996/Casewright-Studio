import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../examples/sample.json' with { type: 'json' };
import { compareBuilds, suggestedChecks } from '../src/harness.js';

for (const [healthy, faulty, outcome] of /** @type {const} */ ([
  [false, false, 'baseline'],
  [false, true, 'baseline'],
  [true, false, 'difference'],
  [true, true, 'missed'],
])) {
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
    assert.deepEqual(result.suggestions, []);
  });
}

const rejection = {
  step: 1,
  changes: [{ kind: 'alert', index: 0, name: '', after: 'Enter a license number' }],
  listCounts: [{ name: 'Drivers', count: 0 }],
};
const healthy = { passed: true, stepChanges: [rejection] };

test('review uses the healthy observations even when the list stayed empty', async () => {
  const plan = { ...sample, steps: sample.steps.slice(0, -1) };
  const result = await compareBuilds(plan, 'local', async (_, __, bad) => bad ? { passed: true } : healthy);
  assert.deepEqual(result.suggestions, [{ afterStep: 1, assertion: sample.steps[4] }]);
  assert.match(result.advice, /invalid driver/);
  assert.equal(plan.steps.length, 4);
  assert.deepEqual(suggestedChecks(plan, { passed: true }), []);
  assert.deepEqual(suggestedChecks(sample, healthy), []);
});

test('custom plans get distinct observed checks at their original steps', () => {
  const plan = { ...sample, steps: [sample.steps[0], sample.steps[3]] };
  const added = { step: 2, changes: [{ kind: 'listCount', index: 0 }],
    listCounts: [{ name: 'Drivers', count: 1 }] };
  assert.deepEqual(suggestedChecks(plan, { passed: true, stepChanges: [rejection, rejection, added] }), [
    { afterStep: 1, assertion: sample.steps[2] },
    { afterStep: 1, assertion: sample.steps[4] },
    { afterStep: 2, assertion: { ...sample.steps[4], value: '1' } },
  ]);
  assert.deepEqual(suggestedChecks(plan, { ...healthy, passed: false }), []);
  const changes = ['alert', 'field', 'listCount'].map(kind => ({ kind, index: 0, name: '', after: 'private' }));
  assert.deepEqual(suggestedChecks(plan, { passed: true, stepChanges: [
    { ...rejection, changes, listCounts: [{ name: 'Drivers', count: 'private' }] },
  ] }), []);
});

test('suggestions follow the entire request group attached to the click', () => {
  const plan = { ...sample, steps: [
    sample.steps[0],
    { action: 'noRequest', method: 'POST', path: '/demo' },
    { action: 'request', method: 'GET', path: '/drivers', status: 200 },
    sample.steps[1],
  ] };
  assert.deepEqual(suggestedChecks(plan, healthy), [
    { afterStep: 3, assertion: sample.steps[2] },
    { afterStep: 3, assertion: sample.steps[4] },
  ]);
});

test('a count before submission does not verify the outcome of the click', () => {
  const plan = { ...sample, steps: [sample.steps[4], sample.steps[0], sample.steps[1]] };
  const run = { passed: true, stepChanges: [{ ...rejection, step: 2 }] };
  assert.deepEqual(suggestedChecks(plan, run), [
    { afterStep: 2, assertion: sample.steps[2] },
    { afterStep: 2, assertion: sample.steps[4] },
  ]);
  plan.steps.push(sample.steps[4]);
  assert.deepEqual(suggestedChecks(plan, run), [{ afterStep: 2, assertion: sample.steps[2] }]);
});

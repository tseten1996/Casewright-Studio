import { isDeepStrictEqual } from 'node:util';
import sample from '../examples/sample.json' with { type: 'json' };
import { isAssertion, requestChecks } from './plan.js';
import { type DemoInput, runDemo } from './runner.js';
import { comparisonObservation } from './observations.js';

// No provider access here. A failed baseline cannot establish regression coverage.
export async function compareBuilds(
  plan: DemoInput, base: string,
  run: (plan: DemoInput, base: string, faulty: boolean) => Promise<{ passed: boolean, stepChanges?: object[] }> = runDemo,
) {
  const healthy = await run(plan, base, false);
  const faulty = await run(plan, base, true);
  const results = { healthy, faulty, suggestions: suggestedChecks(plan, healthy) };
  if (!healthy.passed)
    return { ...results, outcome: 'baseline', advice: 'Check the healthy failure before judging coverage.' };
  if (!faulty.passed)
    return { ...results, outcome: 'difference', advice: 'Only the faulty build failed. Verify that the failure matches the requirement.' };

  return { ...results, outcome: 'missed', advice: comparisonObservation(plan.steps),
    mockAvailable: Boolean(mockCheck(plan)) };
}

// Only emit known demo targets and expectations. Never copy arbitrary page or field text.
export function suggestedChecks(plan, healthy) {
  if (!healthy.passed || plan.url !== '/demo' || plan.steps.length >= 80) return [];
  const suggestions = [];
  function offer(afterStep, action, role, value) {
    const locator = { by: 'role', role, name: '' };
    const matches = step => step.action === action && step.value === value &&
      isDeepStrictEqual(step.locator, locator);
    // Keep the listener group adjacent to its trigger, just as compilePlan expects.
    for (const index of requestChecks(plan.steps, afterStep)) afterStep = index + 1;

    // Only assertions between the same two actions verify this outcome.
    let start = afterStep, end = afterStep;
    while (start > 0 && isAssertion(plan.steps[start - 1])) start--;
    while (end < plan.steps.length && isAssertion(plan.steps[end])) end++;
    if (plan.steps.slice(start, end).some(matches) ||
        suggestions.some(item => item.afterStep >= start && item.afterStep <= end && matches(item.assertion))) return;
    suggestions.push({ afterStep, assertion: { action, locator, value } });
  }

  for (const { step, changes, listCounts } of healthy.stepChanges ?? []) {
    if (!Number.isInteger(step) || step < 1 || step > plan.steps.length) continue;
    const rejected = changes.some(change => change.kind === 'alert' && change.index === 0 &&
      change.name === '' && change.after === 'Enter a license number');
    if (rejected) offer(step, 'text', 'alert', 'Enter a license number');

    const changed = changes.some(change => change.kind === 'listCount' && change.index === 0);
    if ((!changed && !rejected) || listCounts.length !== 1) continue;
    const { name, count } = listCounts[0];
    if (name === 'Drivers' && Number.isSafeInteger(count) && count >= 0)
      offer(step, 'count', 'listitem', String(count));
  }
  return suggestions;
}

// The mock agent only supports its original sample operation.
export function mockCheck(plan) {
  return plan.url === '/demo' && isDeepStrictEqual(plan.steps, sample.steps.slice(0, -1))
    ? sample.steps.at(-1)
    : null;
}

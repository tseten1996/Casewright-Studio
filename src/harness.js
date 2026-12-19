import { isDeepStrictEqual } from 'node:util';
import sample from '../examples/sample.json' with { type: 'json' };
import { runDemo } from './runner.js';
import { comparisonObservation } from './observations.js';

// No provider access here. A failed baseline cannot establish regression coverage.
export async function compareBuilds(plan, base, run = runDemo) {
  const healthy = await run(plan, base, false);
  const faulty = await run(plan, base, true);
  const results = { healthy, faulty };
  if (!healthy.passed)
    return { ...results, outcome: 'baseline', advice: 'Check the healthy failure before judging coverage.' };
  if (!faulty.passed)
    return { ...results, outcome: 'difference', advice: 'Only the faulty build failed. Verify that the failure matches the requirement.' };

  // This repair belongs only to the known example with its final check removed.
  const suggestion = missingCheck(plan);
  return { ...results, outcome: 'missed', advice: comparisonObservation(plan.steps), suggestion };
}

export function missingCheck(plan) {
  return plan.url === '/demo' && isDeepStrictEqual(plan.steps, sample.steps.slice(0, -1))
    ? sample.steps.at(-1)
    : null;
}

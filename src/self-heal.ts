import { isDeepStrictEqual } from 'node:util';
import { proposeRepair } from './agent.js';
import { guardPlan, guardScenario, type GuardedScenario, type GuardReport } from './assertion-guard.js';
import { validateAssertions } from './assertions.js';
import { isAssertion, validatePlan, type Plan, type PlanLocator } from './plan.js';
import { hasCredential } from './projects.js';
import type { ProposalProvider } from './proposal.js';
import { scenarioDigest, validateScenario } from './scenario.js';
import type { ScenarioRunResult } from './scenario-runner.js';
import { triageScenarioFailure, type ScenarioHistory, type ScenarioVerdict } from './triage.js';

export type HealInput = { plan: unknown; failedStep: number; cause: string; candidates: unknown[] };
export type HealResult =
  | { status: 'draft'; plan: Plan; stepIndex: number; index: number; recordId?: string;
      diff: { stepIndex: number; before: PlanLocator; after: PlanLocator } }
  | { status: 'refused'; recordId?: string }
  | { status: 'unavailable'; reason: string };
export type HealOptions = Pick<NonNullable<Parameters<typeof proposeRepair>[4]>, 'record' | 'onRequest'>;

export async function proposeHeal(
  input: HealInput, provider: ProposalProvider, signal: AbortSignal, options?: HealOptions,
): Promise<HealResult> {
  signal.throwIfAborted();
  const unavailable = { status: 'unavailable', reason: 'No repair available.' } as const;
  if (input.cause !== 'target not found' || !input.candidates.length ||
      !Number.isInteger(input.failedStep) || input.failedStep < 1) return unavailable;

  const stepIndex = input.failedStep - 1;
  const original = validatePlan(input.plan);
  const step = original.steps[stepIndex];
  if (step && isAssertion(step)) return { status: 'unavailable', reason: 'Self-healing never changes assertions.' };
  if (!step?.locator) return unavailable;
  const before = step.locator;

  // Save validation allows short values, but repair titles must also exclude short credentials.
  if (hasCredential(original.title)) throw new Error('Remove credentials from the plan title.');

  const result = await proposeRepair(input.plan, stepIndex, input.candidates, signal, { ...options, provider });
  if (result.status === 'refused') return { ...result, status: 'refused' };
  const { plan, index } = result;
  if (guardPlan(original, plan).weakening) throw new Error('The agent did not return a valid proposal.');
  const after = plan.steps[stepIndex].locator;
  return { ...result, status: 'draft', plan, stepIndex, index, diff: { stepIndex, before, after } };
}

export type ScenarioHealInput = {
  scenario: unknown;
  run: ScenarioRunResult;
  // The complete repaired scenario, from any untrusted source.
  candidate: unknown;
  history?: ScenarioHistory;
};
export type ScenarioHealResult =
  // Only a draft. The approval of the old version does not cover it.
  | { status: 'draft'; verdict: ScenarioVerdict; diff: { before: GuardedScenario; after: GuardedScenario }; guard: GuardReport }
  | { status: 'rejected'; reason: string; guard: GuardReport }
  | { status: 'unavailable'; reason: string };

// Changing the scenario would only hide these failures.
const outsideScenario: Partial<Record<ScenarioVerdict, string>> = {
  'app-defect': 'The failure points to a defect in the application.',
  'dependency-failure': 'A dependency was not available. Restore it and run the scenario again.',
  flaky: 'This version is flaky. Find out why its results change before editing it.',
};

function checkedScenario(input: unknown) {
  const { assertions = [], ...scenario } = input as Record<string, unknown>;
  const envelope = validateScenario(scenario);
  return { envelope, guarded: { ...envelope, assertions: validateAssertions(assertions) } };
}

function checkedCandidate(input: unknown): GuardedScenario {
  try {
    return checkedScenario(input).guarded;
  } catch {
    throw new Error('The agent did not return a valid proposal.');
  }
}

export async function proposeScenarioHeal(
  { scenario, run, candidate, history }: ScenarioHealInput,
): Promise<ScenarioHealResult> {
  const { envelope, guarded: before } = checkedScenario(scenario);
  if (envelope.kind === 'browser') return { status: 'unavailable', reason: 'Repair a browser scenario from its failed step.' };
  if (run.verdict !== 'failed' || run.scenarioDigest !== scenarioDigest(envelope))
    return { status: 'unavailable', reason: 'Choose a failed run of this scenario version.' };
  const after = checkedCandidate(candidate);
  const { verdict } = await triageScenarioFailure(run, history);
  const reason = outsideScenario[verdict];
  if (reason) return { status: 'unavailable', reason };

  const guard = guardScenario(before, after);
  if (guard.weakening) return { status: 'rejected', reason: 'The repair weakens an assertion or an expected result.', guard };
  // The guard does not compare this link, and another blueprint can have fewer guardrails.
  if (!isDeepStrictEqual(before.blueprint, after.blueprint))
    return { status: 'rejected', reason: 'A repair cannot change the linked blueprint.', guard };
  if (isDeepStrictEqual(before, after)) return { status: 'rejected', reason: 'The repair changes nothing.', guard };
  return { status: 'draft', verdict, diff: { before, after }, guard };
}

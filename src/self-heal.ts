import { proposeRepair } from './agent.js';
import { guardPlan } from './assertion-guard.js';
import { isAssertion, validatePlan, type Plan, type PlanLocator } from './plan.js';
import { hasCredential } from './projects.js';
import type { ProposalProvider } from './proposal.js';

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

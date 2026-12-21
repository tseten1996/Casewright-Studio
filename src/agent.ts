import { mockProvider } from './mock-provider.js';
import { requestProposal, type Proposal, type ProposalProvider, type ProposalRequest, type ReplyFor } from './proposal.js';
import { mockCheck } from './harness.js';
import { comparisonObservation } from './observations.js';
import { type Plan, validateLocator, validatePlan } from './plan.js';
import { checkSaveData } from './projects.js';

export { mockProvider };

// Only parsed replies reach history. A valid choice can still produce an unsafe draft.
async function reviewProposal<R extends ProposalRequest>(
  provider: ProposalProvider, request: R, signal: AbortSignal, options: Options,
  build: (reply: ReplyFor<R>) => Review,
) {
  const kind = request.kind;
  let proposal: ReplyFor<R> | null = null;
  let result: Review;
  try {
    proposal = await requestProposal(provider, request, signal, options.onRequest);
    result = build(proposal);
  } catch (error) {
    if (!signal.aborted) options.record?.(kind, proposal, false);
    throw error;
  }
  if (options.record) result.recordId = options.record(kind, proposal, true, result.plan);
  return result;
}

type Review = {
  status: 'refused' | 'draft', plan?: Plan, stepIndex?: number, index?: number, recordId?: string,
};
type Options = { record?: RecordProposal, provider?: ProposalProvider, onRequest?: () => void };
type RecordProposal = (kind: string, proposal: Proposal | null, accepted: boolean, draft?: object) => string;

// The provider is injected only by host code. No client-selected models or tools.
export async function proposeCheck(input: unknown, signal: AbortSignal, options: Options = {}) {
  const { provider = mockProvider() } = options;
  signal.throwIfAborted();
  const plan = validatePlan(input);
  checkSaveData(plan);
  const assertion = mockCheck(plan);
  if (!assertion) throw new Error('Use the demo sample without its last check.');

  return reviewProposal(provider, {
    kind: 'check', observation: comparisonObservation(plan.steps),
  }, signal, options, ({ operation }) => {
    if (operation === 'refuse') return { status: 'refused' };
    const draft = validatePlan({ ...plan, steps: [...plan.steps, assertion] });
    return { status: 'draft', plan: draft };
  });
}

export async function proposeRepair(input: unknown, stepIndex: number, candidates: unknown[], signal: AbortSignal, options: Options = {}) {
  const { provider = mockProvider({ choice: 0 }) } = options;
  signal.throwIfAborted();
  const plan = validatePlan(input);
  checkSaveData(plan);
  const step = plan.steps[stepIndex];
  if (!step?.locator || !candidates.length) throw new Error('No repair available.');
  const locators = candidates.map(candidate => validateLocator(candidate));
  return reviewProposal(provider, {
    kind: 'repair',
    action: step.action,
    candidates: locators.map(({ by, role }, index) => ({ index, by, role })),
  }, signal, options, ({ choice }) => {
    if (choice === 'refuse') return { status: 'refused' };
    step.locator = locators[choice];
    const draft = validatePlan(plan);
    checkSaveData(draft);
    return { status: 'draft', plan: draft, stepIndex, index: choice };
  });
}

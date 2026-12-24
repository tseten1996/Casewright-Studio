import { locatorKey, type MemoryReader } from './memory-store.js';
import type { PlanLocator } from './plan.js';
import { requestProposal, type ProposalProvider, type RepairRequest } from './proposal.js';

export type FailedLocator = { route: string; before: PlanLocator };
export type RepairDraft = FailedLocator & { after: PlanLocator };

const proposalLimit = 1024;
const rejectionLimit = 256;

function repairKey({ route, before, after }: RepairDraft): string {
  return JSON.stringify([route, locatorKey(before), locatorKey(after)]);
}

// Rejections last for one server session. Each belongs to the proposal that was dismissed.
export function sessionRejections() {
  const rejected = new Map<string, string>();
  // Decisions can arrive long after a proposal, so this outlasts the drafts awaiting approval.
  const proposals = new Map<string, string>();
  return {
    track(id: string, draft: RepairDraft) {
      if (proposals.size >= proposalLimit) proposals.delete(proposals.keys().next().value);
      proposals.set(id, repairKey(draft));
    },
    // Approval is final. History ignores later decisions too.
    approve(id: string) {
      proposals.delete(id);
    },
    decide(id: string, decision: 'added' | 'discarded') {
      if (decision === 'added') {
        rejected.delete(id);
        return;
      }
      const key = proposals.get(id);
      if (!key) return;
      if (!rejected.has(id) && rejected.size >= rejectionLimit) rejected.delete(rejected.keys().next().value);
      rejected.set(id, key);
    },
    // Returns original trace indexes, because the editor verifies the index of each draft.
    remaining(failed: FailedLocator, candidates: PlanLocator[]): number[] {
      const keys = new Set(rejected.values());
      return [...candidates.keys()].filter(index => !keys.has(repairKey({ ...failed, after: candidates[index] })));
    },
  };
}

// The provider sees a renumbered list. Its choice maps back to the original index.
export function limitCandidates(provider: ProposalProvider, indexes: number[]): ProposalProvider {
  return {
    async propose(request: RepairRequest, signal) {
      const candidates = indexes.map((original, index) => ({ ...request.candidates[original], index }));
      const { choice } = await requestProposal(provider, { ...request, candidates }, signal);
      return { choice: choice === 'refuse' ? choice : indexes[choice] };
    },
  };
}

// Stored locators only select a trace candidate. They never enter a plan themselves.
export async function approvedChoice(
  memory: MemoryReader, failed: FailedLocator, candidates: PlanLocator[], remaining: number[],
): Promise<number | undefined> {
  const repairs = await memory.approvedRepairs(failed);
  const approved = new Set(repairs.map(({ after }) => locatorKey(after)));
  const matches = remaining.filter(index => approved.has(locatorKey(candidates[index])));
  if (!matches.length) return;
  const health = await memory.locatorHealth({ route: failed.route, locators: matches.map(index => candidates[index]) });
  const failing = new Set(health.filter(({ lastPassed }) => !lastPassed).map(({ locator }) => locatorKey(locator)));
  const eligible = matches.filter(index => !failing.has(locatorKey(candidates[index])));
  return eligible.length === 1 ? eligible[0] : undefined;
}

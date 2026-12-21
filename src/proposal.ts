import { z } from 'zod';

// Providers receive only a demo summary or structural hints, plus cancellation.
export type CheckRequest = { kind: 'check', observation: string };
export type RepairRequest = {
  kind: 'repair',
  action: string,
  candidates: Array<{ index: number, by: string, role?: string }>,
};
export type ProposalRequest = CheckRequest | RepairRequest;

type CheckProposal = z.infer<typeof checkProposal>;
// Without strictNullChecks, Zod infers the union-valued choice as optional.
type RepairProposal = Required<z.infer<ReturnType<typeof repairProposal>>>;
export type Proposal = CheckProposal | RepairProposal;

export interface ProposalProvider {
  propose(request: ProposalRequest, signal: AbortSignal): Promise<Proposal>;
}

const checkProposal = z.strictObject({
  operation: z.enum(['appendEmptyDriverCheck', 'refuse']),
});

function repairProposal(count: number) {
  return z.strictObject({
    choice: z.union([z.literal('refuse'), z.int().min(0).lt(count)]),
  });
}

export function proposalSchema(request: ProposalRequest) {
  return request.kind === 'check' ? checkProposal : repairProposal(request.candidates.length);
}

export function parseProposal(schema: ReturnType<typeof proposalSchema>, value: unknown): Proposal {
  // Both strict schemas require their single field at runtime.
  return schema.parse(value) as Proposal;
}

export function requestProposal(
  provider: ProposalProvider, request: CheckRequest, signal: AbortSignal, onRequest?: () => void,
): Promise<CheckProposal>;
export function requestProposal(
  provider: ProposalProvider, request: RepairRequest, signal: AbortSignal,
): Promise<RepairProposal>;
export async function requestProposal(
  provider: ProposalProvider, request: ProposalRequest, signal: AbortSignal, onRequest?: () => void,
): Promise<Proposal> {
  signal.throwIfAborted();
  // Fix the allowed choices before dispatch and validate even typed providers.
  const schema = proposalSchema(request);
  try {
    onRequest?.();
    const reply = await provider.propose(request, signal);
    signal.throwIfAborted();
    return parseProposal(schema, reply);
  } catch {
    signal.throwIfAborted();
    throw new Error('The agent did not return a valid proposal.');
  }
}

import { z } from 'zod';

// Providers receive only a demo summary or structural hints, plus cancellation.
/**
 * @typedef {{kind: 'check', observation: string}} CheckRequest
 * @typedef {{kind: 'repair', action: string, candidates: Array<{index: number, by: string, role?: string}>}} RepairRequest
 * @typedef {CheckRequest | RepairRequest} ProposalRequest
 * @typedef {z.infer<typeof checkProposal> | z.infer<ReturnType<typeof repairProposal>>} Proposal
 * @typedef {{propose(request: ProposalRequest, signal: AbortSignal): Promise<Proposal>}} ProposalProvider
 */

const checkProposal = z.strictObject({
  operation: z.enum(['appendEmptyDriverCheck', 'refuse']),
});

function repairProposal(count) {
  return z.strictObject({
    choice: z.union([z.literal('refuse'), z.int().min(0).lt(count)]),
  });
}

/** @param {ProposalRequest} request */
export function proposalSchema(request) {
  return request.kind === 'check' ? checkProposal : repairProposal(request.candidates.length);
}

/**
 * @overload
 * @param {ProposalProvider} provider
 * @param {CheckRequest} request
 * @param {AbortSignal} signal
 * @param {() => void} [onRequest]
 * @returns {Promise<z.infer<typeof checkProposal>>}
 */
/**
 * @overload
 * @param {ProposalProvider} provider
 * @param {RepairRequest} request
 * @param {AbortSignal} signal
 * @returns {Promise<z.infer<ReturnType<typeof repairProposal>>>}
 */
/**
 * @param {ProposalProvider} provider
 * @param {ProposalRequest} request
 * @param {AbortSignal} signal
 * @param {() => void} [onRequest]
 */
export async function requestProposal(provider, request, signal, onRequest) {
  signal.throwIfAborted();
  // Fix the allowed choices before dispatch and validate even typed providers.
  const schema = proposalSchema(request);
  try {
    onRequest?.();
    const reply = await provider.propose(request, signal);
    signal.throwIfAborted();
    return schema.parse(reply);
  } catch {
    signal.throwIfAborted();
    throw new Error('The agent did not return a valid proposal.');
  }
}

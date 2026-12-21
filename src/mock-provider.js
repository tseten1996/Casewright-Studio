import { Usage } from '@openai/agents-core';
import { agentTurn } from './agent-turn.js';

/** @param {unknown} [reply] */
export function mockProvider(reply = { operation: 'appendEmptyDriverCheck' }) {
  /** @satisfies {import('./proposal.js').ProposalProvider & import('@openai/agents-core').Model} */
  const provider = {
    async propose(request, signal) {
      return agentTurn(this, request, signal);
    },
    async getResponse() {
      return {
        usage: new Usage(),
        output: [{
          type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(reply) }],
        }],
      };
    },
    async *getStreamedResponse() {
      throw new Error('Streaming is disabled.');
    },
  };
  return provider;
}

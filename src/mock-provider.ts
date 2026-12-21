import { Usage, type Model } from '@openai/agents-core';
import type { ProposalProvider } from './proposal.js';
import { agentTurn } from './agent-turn.js';

export function mockProvider(reply: unknown = { operation: 'appendEmptyDriverCheck' }) {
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
  } satisfies ProposalProvider & Model;
  return provider;
}

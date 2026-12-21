import { OpenAIResponsesModel } from '@openai/agents-openai';
import OpenAI from 'openai';
import type { ProposalProvider } from './proposal.js';
import { agentTurn } from './agent-turn.js';

export function openAIProvider(apiKey: string): ProposalProvider {
  const client = new OpenAI({
    apiKey, baseURL: 'https://api.openai.com/v1', maxRetries: 0, timeout: 30_000,
  });
  const model = new OpenAIResponsesModel(client, 'gpt-4.1-mini');
  return {
    propose(request, signal) {
      return agentTurn(model, request, signal);
    },
  };
}

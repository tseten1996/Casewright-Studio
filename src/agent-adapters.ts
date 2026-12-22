import { mockProvider } from './mock-provider.js';
import { openAIProvider } from './openai-provider.js';
import type { ProposalProvider } from './proposal.js';

export type AdapterId = 'mock' | 'openai' | 'claude' | 'copilot';
export type AdapterInfo = {
  id: AdapterId;
  label: string;
  available: boolean;
  remote: boolean;
  reason?: string;
};
export type AdapterOptions = {
  env?: NodeJS.ProcessEnv;
  load?: (specifier: string) => Promise<unknown>;
};

function openAIConfigured(env: NodeJS.ProcessEnv): boolean {
  return env.CASEWRIGHT_AGENT_PROVIDER === 'openai' && !!env.OPENAI_API_KEY?.trim();
}

async function optionalAdapter(
  id: 'claude' | 'copilot', label: string, specifier: string, load: AdapterOptions['load'],
): Promise<AdapterInfo> {
  const info = { id, label, available: false, remote: true };
  try {
    if (load) await load(specifier);
    else await import(specifier);
  } catch {
    return { ...info, reason: 'Optional SDK unavailable.' };
  }
  // Installing the SDK alone does not provide a Casewright adapter.
  return { ...info, reason: 'Adapter not implemented.' };
}

export async function listAdapters({ env = process.env, load }: AdapterOptions = {}): Promise<AdapterInfo[]> {
  const available = openAIConfigured(env);
  return [
    { id: 'mock', label: 'Offline mock', available: true, remote: false },
    { id: 'openai', label: 'OpenAI', available, remote: true,
      ...(!available && { reason: 'OpenAI is not configured.' }) },
    await optionalAdapter('claude', 'Claude', '@anthropic-ai/claude-agent-sdk', load),
    await optionalAdapter('copilot', 'GitHub Copilot', '@github/copilot-sdk', load),
  ];
}

// Callers must dispatch through requestProposal to validate each reply.
export async function createProvider(id?: unknown, { env = process.env }: AdapterOptions = {}): Promise<ProposalProvider> {
  if (arguments.length === 0 || id === 'mock') return mockProvider();
  if (id === 'openai' && openAIConfigured(env)) return openAIProvider(env.OPENAI_API_KEY.trim());
  if (id === 'openai' || id === 'claude' || id === 'copilot') {
    throw new Error('Agent adapter unavailable.');
  }
  throw new Error('Unknown agent adapter.');
}

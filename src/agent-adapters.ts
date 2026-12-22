import { copilotProvider } from './copilot-provider.js';
import { claudeProvider } from './claude-provider.js';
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
  id: 'claude' | 'copilot', env: NodeJS.ProcessEnv, load: AdapterOptions['load'],
): Promise<{ info: AdapterInfo, sdk?: unknown }> {
  const label = id === 'claude' ? 'Claude' : 'GitHub Copilot';
  const info = { id, label, available: false, remote: true };
  if (env.CASEWRIGHT_AGENT_PROVIDER !== id || (id === 'claude' && !env.ANTHROPIC_API_KEY?.trim())) {
    return { info: { ...info, reason: label + ' is not configured.' } };
  }
  const specifier = id === 'claude' ? '@anthropic-ai/claude-agent-sdk' : '@github/copilot-sdk';
  try {
    const sdk = await (load ? load(specifier) : import(specifier));
    return { info: { ...info, available: true }, sdk };
  } catch {
    return { info: { ...info, reason: 'Optional SDK unavailable.' } };
  }
}

export async function listAdapters({ env = process.env, load }: AdapterOptions = {}): Promise<AdapterInfo[]> {
  const available = openAIConfigured(env);
  return [
    { id: 'mock', label: 'Offline mock', available: true, remote: false },
    { id: 'openai', label: 'OpenAI', available, remote: true,
      ...(!available && { reason: 'OpenAI is not configured.' }) },
    (await optionalAdapter('claude', env, load)).info,
    (await optionalAdapter('copilot', env, load)).info,
  ];
}

// Callers must dispatch through requestProposal to validate each reply.
export async function createProvider(id?: unknown, { env = process.env, load }: AdapterOptions = {}): Promise<ProposalProvider> {
  if (arguments.length === 0 || id === 'mock') return mockProvider();
  if (id === 'openai' && openAIConfigured(env)) return openAIProvider(env.OPENAI_API_KEY.trim());
  if (id === 'claude' || id === 'copilot') {
    const { info, sdk } = await optionalAdapter(id, env, load);
    if (info.available) return id === 'claude' ? claudeProvider(sdk, env) : copilotProvider(sdk, env);
  }
  if (id === 'openai' || id === 'claude' || id === 'copilot') {
    throw new Error('Agent adapter unavailable.');
  }
  throw new Error('Unknown agent adapter.');
}

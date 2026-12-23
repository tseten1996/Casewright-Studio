import { listAdapters, type AdapterId, type AdapterOptions } from './agent-adapters.js';
import { composioConfig } from './composio.js';
import type { Integration } from './integrations.js';
import { localOrigin } from './local-runner.js';
import { modelInfo } from './planner.js';
import { trustedOrigin } from './trusted-origin.js';

type ConnectionId = `agent-${AdapterId}` | 'model-planner' | 'composio' | 'github-history'
  | 'local-app' | 'trusted-origin' | 'storage';
export type ConnectionStatus = {
  id: ConnectionId;
  label: string;
  status: 'configured' | 'not-configured' | 'unavailable';
  reason: string;
  envVars: string[];
  setup: string;
};
export type ConnectionContext = {
  integration?: Integration | null;
  trustedOrigin?: string;
  projectFile?: string;
  load?: AdapterOptions['load'];
};

const agentSetup = {
  mock: { envVars: [], setup: 'No setup required.' },
  openai: {
    envVars: ['CASEWRIGHT_AGENT_PROVIDER', 'OPENAI_API_KEY'],
    setup: 'Select the provider and set its key.',
  },
  claude: {
    envVars: ['CASEWRIGHT_AGENT_PROVIDER', 'ANTHROPIC_API_KEY'],
    setup: 'Select the provider, set its key and install the SDK.',
  },
  copilot: {
    envVars: ['CASEWRIGHT_AGENT_PROVIDER'],
    setup: 'Select the provider and install the SDK.',
  },
};

// Keep in sync with the private validRepo in github.ts.
const validRepo = /^[\w-]+\/[\w.-]+$/;

export async function connectionStatuses(env: NodeJS.ProcessEnv, context: ConnectionContext): Promise<ConnectionStatus[]> {
  const planner = modelInfo().enabled;
  const adapters = await listAdapters({ env, load: context.load });
  const composio = composioConfig(env);
  const repo = validRepo.test(env.CASEWRIGHT_GITHUB_REPO ?? '');
  const local = localOrigin(env.CASEWRIGHT_APP_ORIGIN);
  const trusted = trustedOrigin(context.trustedOrigin);
  const file = context.projectFile;
  return [
    {
      id: 'model-planner', label: 'Model planner', status: planner ? 'configured' : 'not-configured',
      reason: planner ? 'Planner enabled.' : 'Planner disabled.',
      envVars: ['MODEL_BASE_URL', 'MODEL_NAME', 'MODEL_API_KEY'],
      setup: 'Set the base URL and model name. Add a key if required.',
    },
    ...adapters.map(({ id, label, available, reason }): ConnectionStatus => ({
      id: `agent-${id}`, label,
      status: available ? 'configured' : reason === 'Optional SDK unavailable.' ? 'unavailable' : 'not-configured',
      reason: reason ?? (id === 'mock' ? 'Available offline.' : 'Adapter available.'),
      ...agentSetup[id],
    })),
    {
      id: 'composio', label: 'Composio',
      status: composio.warning ? 'unavailable' : composio.config ? 'configured' : 'not-configured',
      reason: composio.warning ?? (composio.config ? 'Credentials configured.' : 'No API key set.'),
      envVars: ['COMPOSIO_API_KEY', 'CASEWRIGHT_COMPOSIO_USER_ID', 'CASEWRIGHT_COMPOSIO_DESTINATIONS'],
      setup: 'Set the key and user ID. Optionally allow specific destinations.',
    },
    {
      id: 'github-history', label: 'GitHub history', status: repo ? 'configured' : 'not-configured',
      reason: repo ? 'Repository configured.' : 'No valid repository set.',
      envVars: ['CASEWRIGHT_GITHUB_REPO', 'CASEWRIGHT_GITHUB_PATH', 'CASEWRIGHT_GITHUB_TOKEN'],
      setup: 'Set the repository and file path. Add a token if required.',
    },
    {
      id: 'local-app', label: 'Local app', status: local ? 'configured' : 'not-configured',
      reason: local ? 'Local origin configured.' : 'No valid local origin set.',
      envVars: ['CASEWRIGHT_APP_ORIGIN'], setup: 'Set a loopback HTTP origin.',
    },
    {
      id: 'trusted-origin', label: 'Trusted origin', status: trusted ? 'configured' : 'not-configured',
      reason: trusted ? 'Trusted origin configured.' : 'No trusted origin set.',
      envVars: ['CASEWRIGHT_TRUSTED_ORIGIN'], setup: 'Set a canonical HTTPS origin.',
    },
    {
      id: 'storage', label: 'Storage', status: 'configured',
      reason: file === ':memory:' ? 'in-memory' : file ? 'custom file' : 'default location',
      envVars: ['CASEWRIGHT_DB'], setup: 'Leave unset to use the default location.',
    },
  ];
}

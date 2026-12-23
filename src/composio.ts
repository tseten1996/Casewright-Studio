import { parseRef, type ExternalRef, type Integration, type IntegrationAdapter } from './integrations.js';

export type ComposioConfig = { apiKey: string; userId: string; destinations: ExternalRef[] };

export function composioConfig(env = process.env): { config?: ComposioConfig; warning?: string } {
  const apiKey = env.COMPOSIO_API_KEY?.trim();
  if (!apiKey) return {};
  if (!/^[\x21-\x7e]{16,256}$/.test(apiKey))
    return { warning: 'Composio disabled. COMPOSIO_API_KEY is not a valid key.' };
  const userId = env.CASEWRIGHT_COMPOSIO_USER_ID;
  if (!userId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(userId))
    return { warning: 'Composio disabled. Set CASEWRIGHT_COMPOSIO_USER_ID to 1-128 letters, digits, _ . : or -.' };

  const config: ComposioConfig = { apiKey, userId, destinations: [] };
  const raw = env.CASEWRIGHT_COMPOSIO_DESTINATIONS;
  if (!raw) return { config };
  const entries = raw.split(',', 17);
  if (entries.length <= 16) {
    try {
      const refs = entries.map(parseRef);
      config.destinations = [...new Map(refs.map(item => [item.ref, item])).values()];
      return { config };
    } catch {
      // A partially valid allowlist must not enable delivery.
    }
  }
  return { config, warning: 'Composio destinations ignored. Use comma-separated owner/repo/issues/N, TEAM-N or jira:PROJ-N references.' };
}

export const composioEndpoint = 'https://backend.composio.dev/api/v3.1/tools/execute/';
export const composioToolkitVersion = 'latest';

function githubArgs(ref: Extract<ExternalRef, { kind: 'github' }>) {
  return { owner: ref.owner, repo: ref.repo, issue_number: ref.number };
}

export function composioAdapter({ apiKey, userId }: ComposioConfig, request = fetch): IntegrationAdapter {
  async function execute(slug: string, args: object, signal: AbortSignal) {
    try {
      const response = await request(composioEndpoint + slug, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: userId, version: composioToolkitVersion, arguments: args }),
      });
      const text = await response.text();
      if (response.ok && Buffer.byteLength(text) <= 262_144) {
        const result = JSON.parse(text);
        if (result?.successful === true) return result.data;
      }
    } catch {
      // Discard transport and parser details, which may contain credentials.
    }
    throw new Error('Composio request failed.');
  }

  return {
    id: 'composio', label: 'Composio',
    async fetchItem(ref, signal) {
      let data;
      if (ref.kind === 'github')
        data = await execute('GITHUB_GET_AN_ISSUE', githubArgs(ref), signal);
      else if (ref.kind === 'linear')
        data = await execute('LINEAR_GET_LINEAR_ISSUE', { issue_id: ref.id }, signal);
      else throw new Error('Composio request failed.');
      let root = data;
      if (typeof data === 'string') {
        try {
          root = JSON.parse(data);
        } catch {
          throw new Error('Composio request failed.');
        }
      }
      for (const item of [root, root?.data, root?.issue, root?.data?.issue]) {
        if (typeof item?.title !== 'string') continue;
        const body = typeof item.body === 'string' ? item.body : item.description;
        return { title: item.title, body: typeof body === 'string' ? body : '' };
      }
      return undefined;
    },
    async postComment(ref, body, signal) {
      if (ref.kind === 'github')
        await execute('GITHUB_CREATE_AN_ISSUE_COMMENT', { ...githubArgs(ref), body }, signal);
      else if (ref.kind === 'linear')
        await execute('LINEAR_CREATE_LINEAR_COMMENT', { issueId: ref.id, body }, signal);
      else throw new Error('Composio request failed.');
    },
  };
}

export function integrationFromEnv(env = process.env, request = fetch): { integration?: Integration; warning?: string } {
  const { config, ...warnings } = composioConfig(env);
  if (!config) return warnings;
  return { integration: { adapter: composioAdapter(config, request), destinations: config.destinations }, ...warnings };
}

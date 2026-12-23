import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { secretsFromEnv } from '../src/scrubber.js';
import { connectionStatuses } from '../src/connections.js';

const schema = z.strictObject({
  id: z.string(), label: z.string(), status: z.enum(['configured', 'not-configured', 'unavailable']),
  reason: z.string().min(1), envVars: z.array(z.string().regex(/^[A-Z_]+$/)), setup: z.string().min(1),
});

test('blank settings leave only offline mock and default storage configured', async t => {
  const base = process.env.MODEL_BASE_URL;
  process.env.MODEL_BASE_URL = '';
  t.after(() => { if (base === undefined) delete process.env.MODEL_BASE_URL; else process.env.MODEL_BASE_URL = base; });
  const rows = z.array(schema).length(10).parse(await connectionStatuses({}, {}));
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, [row.status, row.reason]])), {
    'model-planner': ['not-configured', 'Planner disabled.'],
    'agent-mock': ['configured', 'Available offline.'],
    'agent-openai': ['not-configured', 'OpenAI is not configured.'],
    'agent-claude': ['not-configured', 'Claude is not configured.'],
    'agent-copilot': ['not-configured', 'GitHub Copilot is not configured.'],
    composio: ['not-configured', 'No API key set.'],
    'github-history': ['not-configured', 'No valid repository set.'],
    'local-app': ['not-configured', 'No valid local origin set.'],
    'trusted-origin': ['not-configured', 'No trusted origin set.'],
    storage: ['configured', 'default location'],
  });
});

const key = 'sk-SENTINEL-1234567890abcdef';
for (const [id, env, status, reason] of /** @type {const} */ ([
  ['composio', { COMPOSIO_API_KEY: 'short' }, 'unavailable',
    'Composio disabled. COMPOSIO_API_KEY is not a valid key.'],
  ['composio', { COMPOSIO_API_KEY: key, CASEWRIGHT_COMPOSIO_USER_ID: 'bad id' }, 'unavailable',
    'Composio disabled. Set CASEWRIGHT_COMPOSIO_USER_ID to 1-128 letters, digits, _ . : or -.'],
  ['composio', { COMPOSIO_API_KEY: key, CASEWRIGHT_COMPOSIO_USER_ID: 'ok', CASEWRIGHT_COMPOSIO_DESTINATIONS: '?' },
    'unavailable', 'Composio destinations ignored. Use comma-separated owner/repo/issues/N, TEAM-N or jira:PROJ-N references.'],
  ['agent-openai', { CASEWRIGHT_AGENT_PROVIDER: 'openai' }, 'not-configured', 'OpenAI is not configured.'],
  ['agent-claude', { CASEWRIGHT_AGENT_PROVIDER: 'claude', ANTHROPIC_API_KEY: key }, 'unavailable', 'Optional SDK unavailable.'],
  ['github-history', { CASEWRIGHT_GITHUB_REPO: 'invalid' }, 'not-configured', 'No valid repository set.'],
])) {
  test(id + ' reports ' + reason, async () => {
    const rows = await connectionStatuses(env, { load: async () => { throw new Error(key); } });
    const row = rows.find(item => item.id === id);
    assert.deepEqual([row.status, row.reason], [status, reason]);
  });
}

test('configured rows disclose no values, fragments, lengths or hashes', async t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  const secrets = {
    MODEL_API_KEY: key, OPENAI_API_KEY: key + 'Q', ANTHROPIC_API_KEY: key + 'ZY',
    CASEWRIGHT_GITHUB_TOKEN: 'ghp_XQ9876543210fedcba', COMPOSIO_API_KEY: key + 'UVW',
  };
  process.env = {
    ...secrets, MODEL_BASE_URL: 'https://hidden.test', MODEL_NAME: 'private-model',
    CASEWRIGHT_AGENT_PROVIDER: 'openai', CASEWRIGHT_COMPOSIO_USER_ID: 'private-user',
    CASEWRIGHT_COMPOSIO_DESTINATIONS: 'PRIVATE-42', CASEWRIGHT_GITHUB_REPO: 'private/repo',
    CASEWRIGHT_GITHUB_PATH: 'private/path', CASEWRIGHT_APP_ORIGIN: 'http://127.0.0.1:8877',
  };
  const rows = await connectionStatuses(process.env, { trustedOrigin: 'https://hidden.test', projectFile: '/private/db' });
  z.array(schema).length(10).parse(rows);
  for (const [id, reason] of Object.entries({
    'model-planner': 'Planner enabled.', 'agent-openai': 'Adapter available.', composio: 'Credentials configured.',
    'github-history': 'Repository configured.', 'local-app': 'Local origin configured.',
    'trusted-origin': 'Trusted origin configured.', storage: 'custom file',
  })) {
    const row = rows.find(item => item.id === id);
    assert.deepEqual([row.status, row.reason], ['configured', reason]);
  }
  const json = JSON.stringify({ connections: rows });
  assert.doesNotMatch(json, /[a-f0-9]{8}|private|hidden|8877|https?:/i);
  for (const secret of secretsFromEnv(Object.keys(secrets))) {
    for (let i = 0; i <= secret.length - 4; i++) assert.ok(!json.includes(secret.slice(i, i + 4)));
    assert.ok(!json.includes(String(secret.length)));
  }
});

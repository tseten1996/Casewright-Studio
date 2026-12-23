import assert from 'node:assert/strict';
import test from 'node:test';
import { integrationFromEnv } from '../src/composio.js';
import { intake, integrationErrors, parseRef } from '../src/integrations.js';

const key = 'synthetic-composio-key';
const env = { COMPOSIO_API_KEY: ' ' + key + ' ', CASEWRIGHT_COMPOSIO_USER_ID: 'studio' };

test('only valid opt-in credentials enable intake, without making requests', () => {
  let calls = 0;
  const request = async () => { calls++; return Response.json({}); };
  assert.deepEqual(integrationFromEnv({}, request), {});
  assert.deepEqual(integrationFromEnv({ COMPOSIO_API_KEY: '  ' }, request), {});
  for (const value of ['short', 'invalid key with spaces', 'a'.repeat(257), 'é'.repeat(16)]) {
    assert.deepEqual(integrationFromEnv({ COMPOSIO_API_KEY: value }, request),
      { warning: 'Composio disabled. COMPOSIO_API_KEY is not a valid key.' });
  }
  for (const value of [undefined, 'bad id!', 'x'.repeat(129)]) {
    assert.deepEqual(integrationFromEnv({ ...env, CASEWRIGHT_COMPOSIO_USER_ID: value }, request),
      { warning: 'Composio disabled. Set CASEWRIGHT_COMPOSIO_USER_ID to 1-128 letters, digits, _ . : or -.' });
  }
  const result = integrationFromEnv(env, request);
  assert.deepEqual(result.integration.destinations, []);
  assert.equal(result.warning, undefined);
  assert.equal(calls, 0);
});

test('destinations are canonical, unique and discarded together on invalid input or overflow', () => {
  const configure = value => integrationFromEnv({ ...env, CASEWRIGHT_COMPOSIO_DESTINATIONS: value }, async () => Response.json({}));
  const valid = configure('acme/store/issues/3, ENG-9,eng-9');
  assert.deepEqual(valid.integration.destinations, [parseRef('acme/store/issues/3'), parseRef('ENG-9')]);
  assert.equal(valid.warning, undefined);
  const jira = configure('jira:proj-7,JIRA:PROJ-7,ENG-1');
  assert.deepEqual(jira.integration.destinations.map(item => item.ref), ['jira:PROJ-7', 'ENG-1']);
  assert.equal(jira.warning, undefined);
  for (const value of ['ENG-1,jira:PROJ-0', 'acme/store/issues/3,https://x', Array(17).fill('ENG-9').join(',')]) {
    const result = configure(value);
    assert.deepEqual(result.integration.destinations, []);
    assert.equal(result.warning, 'Composio destinations ignored. Use comma-separated owner/repo/issues/N, TEAM-N or jira:PROJ-N references.');
  }
});

const github = parseRef('acme/store/issues/12');
const linear = parseRef('ENG-7');
const signal = new AbortController().signal;

function recording(data) {
  const calls = [];
  const { integration } = integrationFromEnv(env, async (url, options) => {
    calls.push([url, options]);
    return Response.json({ successful: true, data });
  });
  return { adapter: integration.adapter, calls };
}

function expected(slug, args) {
  return ['https://backend.composio.dev/api/v3.1/tools/execute/' + slug, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'x-api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ user_id: 'studio', version: 'latest', arguments: args }),
  }];
}

test('GitHub and Linear reads send only the issue identifiers and normalize issue text', async () => {
  const { adapter, calls } = recording({ title: 'Bug', description: 'Details', extra: true });
  for (const ref of [github, linear])
    assert.deepEqual(await adapter.fetchItem(ref, signal), { title: 'Bug', body: 'Details' });
  assert.ok(calls.every(([, options]) => options.signal === signal));
  assert.deepEqual(calls, [
    expected('GITHUB_GET_AN_ISSUE', { owner: 'acme', repo: 'store', issue_number: 12 }),
    expected('LINEAR_GET_LINEAR_ISSUE', { issue_id: 'ENG-7' }),
  ]);
});

test('reads unwrap one JSON layer and use the first titled issue, leaving screening to intake', async () => {
  const issue = { title: 'Bug', body: 'Steps', description: 'Ignored' };
  for (const data of [issue, { data: issue }, { issue }, JSON.stringify({ data: { issue } })]) {
    assert.deepEqual(await recording(data).adapter.fetchItem(linear, signal), { title: 'Bug', body: 'Steps' });
  }
  assert.deepEqual(await recording({ title: 'First', body: 1, issue }).adapter.fetchItem(github, signal),
    { title: 'First', body: '' });
  await assert.rejects(intake(recording({ title: 1 }).adapter, github.ref), { message: integrationErrors.shape });
  await assert.rejects(intake(recording({ title: 'Bug', body: 'api_key=synthetic123456789' }).adapter, github.ref),
    { message: integrationErrors.secret });
});

test('invalid replies, oversized UTF-8, and transport failures expose only a fixed plain Error', async () => {
  const detail = 'upstream ' + key;
  for (const request of [
    async () => Response.json({ successful: false, error: detail }),
    async () => Response.json({ successful: 'true' }),
    async () => Response.json({ successful: true }, { status: 401 }),
    async () => new Response(detail),
    async () => Response.json({ successful: true, data: detail }),
    async () => Response.json({ successful: true, data: { title: 'é'.repeat(131072) } }),
    async () => { throw new TypeError(detail); },
    async () => { throw new DOMException(detail, 'AbortError'); },
  ]) {
    const { adapter } = integrationFromEnv(env, request).integration;
    await assert.rejects(adapter.fetchItem(github, signal), error =>
      error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && error.message === 'Composio request failed.');
  }
});

test('comments send only the destination and body and ignore response data', async () => {
  const { adapter, calls } = recording('ignored');
  const body = 'Reviewed';
  await adapter.postComment(github, body, signal);
  await adapter.postComment(linear, body, signal);
  assert.ok(calls.every(([, options]) => options.signal === signal));
  assert.deepEqual(calls, [
    expected('GITHUB_CREATE_AN_ISSUE_COMMENT', { owner: 'acme', repo: 'store', issue_number: 12, body }),
    expected('LINEAR_CREATE_LINEAR_COMMENT', { issueId: 'ENG-7', body }),
  ]);
});

test('Jira reads and comments fail without calling any Composio tool', async () => {
  const { adapter, calls } = recording({});
  const jira = parseRef('jira:proj-7');
  const error = { message: 'Composio request failed.' };
  await assert.rejects(adapter.fetchItem(jira, signal), error);
  await assert.rejects(adapter.postComment(jira, 'Reviewed', signal), error);
  assert.equal(calls.length, 0);
});

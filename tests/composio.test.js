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

const jira = parseRef('jira:PROJ-7');

test('Jira comments send only the issue key and reviewed Markdown and ignore response data', async () => {
  const { adapter, calls } = recording({ id: '1' });
  const body = '# Proof Pack\n**Passed**';
  assert.equal(await adapter.postComment(jira, body, signal), undefined);
  assert.deepEqual(calls, [expected('JIRA_ADD_COMMENT', { issue_id_or_key: 'PROJ-7', comment: body })]);
});

test('Jira reads request only summary and description and map the first issue with a summary', async () => {
  const issue = { fields: { summary: 'T', description: ' Details ' } };
  for (const root of [issue, { data: issue }, { issue }, { data: { issue } }]) {
    for (const data of [root, JSON.stringify(root)]) {
      const { adapter, calls } = recording(data);
      assert.deepEqual(await adapter.fetchItem(jira, signal), { title: 'T', body: ' Details ' });
      assert.deepEqual(calls, [expected('JIRA_GET_ISSUE', {
        issue_id_or_key: 'PROJ-7', fields: ['summary', 'description'],
      })]);
    }
  }
  for (const fields of [{ summary: 'First' }, { summary: 'First', description: null }])
    assert.deepEqual(await recording({ fields, issue }).adapter.fetchItem(jira, signal), { title: 'First', body: '' });
});

test('Jira rejects unrelated titles, invalid descriptions and malformed JSON with fixed errors', async () => {
  for (const data of [{ title: 'Bug' }, { fields: { summary: 1 } }, [],
    { fields: { summary: 'T', description: { type: 'paragraph' } } }]) {
    const { adapter } = recording(data);
    assert.equal(await adapter.fetchItem(jira, signal), undefined);
    await assert.rejects(intake(adapter, jira.ref), { message: integrationErrors.shape });
  }
  const { adapter } = recording('not json');
  await assert.rejects(adapter.fetchItem(jira, signal), { message: 'Composio request failed.' });
  await assert.rejects(intake(adapter, jira.ref), { message: integrationErrors.unavailable });
});

function jiraDoc(content) {
  return recording({ fields: { summary: 'Checkout fails', description: { type: 'doc', content } } });
}

test('Jira intake screens paragraph text from a single read', async () => {
  const { adapter, calls } = jiraDoc([{ type: 'paragraph', content: [{ type: 'text', text: 'Card declined' }] }]);
  assert.equal((await intake(adapter, jira.ref, signal)).text, 'Checkout fails — Card declined');
  assert.equal(calls.length, 1);
  const secret = jiraDoc([{ type: 'text', text: 'api_key=synthetic123456789' }]);
  await assert.rejects(intake(secret.adapter, jira.ref), { message: integrationErrors.secret });
});

test('Jira ADF keeps visible labels and block breaks without links, cards or media', async () => {
  const url = 'https://example.org/private';
  const { adapter } = jiraDoc([
    { type: 'paragraph', content: [
      { type: 'text', text: 'Hello', marks: [{ type: 'link', attrs: { href: url } }] },
      { type: 'hardBreak' }, { type: 'mention', attrs: { text: '@Sam' } },
    ] },
    { type: 'paragraph', content: [
      { type: 'media', attrs: { url } }, { type: 'inlineCard', attrs: { url } },
      { type: 'emoji', attrs: { shortName: ':wave:' } },
    ] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [
      { type: 'paragraph', content: [{ type: 'status', attrs: { text: 'Open' } }] },
    ] }] },
    null, { type: 'panel', content: 'bad' },
  ]);
  assert.deepEqual(await adapter.fetchItem(jira, signal), { title: 'Checkout fails', body: 'Hello\n@Sam\n:wave:\nOpen\n\n' });
});

test('Jira ADF stops at the depth, node and output limits', async () => {
  const text = { type: 'text', text: 'x' };
  /** @type {object} */
  let nested = text;
  for (let i = 0; i < 40; i++) nested = { type: 'section', content: [nested] };
  for (const content of [[text, nested, text], [text, ...Array(20_000).fill({}), text]]) {
    const { adapter } = jiraDoc(content);
    assert.deepEqual(await adapter.fetchItem(jira, signal), { title: 'Checkout fails', body: 'x' });
  }
  const { adapter } = jiraDoc([{ type: 'text', text: 'x'.repeat(25_000) }]);
  await assert.rejects(intake(adapter, jira.ref), { message: integrationErrors.size });
  const item = await adapter.fetchItem(jira, signal);
  assert.ok(item && typeof item === 'object' && 'body' in item && typeof item.body === 'string');
  assert.equal(item.body.length, 20_001);
});

test('Jira comment failures expose a fixed error without retrying', async t => {
  for (const reply of [
    async () => Response.json({ successful: false, error: key }),
    async () => Response.json({ successful: true }, { status: 500 }),
    async () => Response.json({ successful: true, data: 'é'.repeat(131072) }),
    async () => { throw new Error(key); },
  ]) {
    const request = t.mock.fn(reply);
    const { adapter } = integrationFromEnv(env, request).integration;
    await assert.rejects(adapter.postComment(jira, 'Reviewed', signal), { message: 'Composio request failed.' });
    assert.equal(request.mock.callCount(), 1);
  }
});

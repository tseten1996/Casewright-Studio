import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { integrationFromEnv } from '../src/composio.js';
import { fakeAdapter, integrationErrors, parseRef } from '../src/integrations.js';
import { proofStore } from '../src/proof-store.js';
import { makeServer } from '../src/server.js';

const localFetch = globalThis.fetch;
const destination = 'acme/store/issues/3';
const routes = ['intake', 'deliver-confirm', 'deliver'];
const prefix = '/api/integrations/';

/** @param {ReturnType<typeof fakeAdapter> | import('../src/integrations.js').Integration | null | "env"} [adapter] */
async function workspace(t, adapter = fakeAdapter(), key = '', allowed = destination) {
  const home = await mkdtemp(join(tmpdir(), 'cw-apps-'));
  const previous = { ...process.env };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'test-local-secret-244' });
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.CASEWRIGHT_COMPOSIO_USER_ID;
  if (key) process.env.COMPOSIO_API_KEY = key;
  const outbound = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
  t.after(async () => {
    for (const name of ['HOME', 'USERPROFILE', 'OPENAI_API_KEY', 'COMPOSIO_API_KEY', 'CASEWRIGHT_COMPOSIO_USER_ID']) {
      if (name in previous) process.env[name] = previous[name];
      else delete process.env[name];
    }
    await rm(home, { recursive: true, force: true });
    assert.equal(outbound.mock.callCount(), 0);
  });
  const db = join(home, 'projects.db');
  const server = adapter === 'env' ? makeServer(db) : makeServer(db, undefined, undefined, undefined,
    undefined, undefined, undefined, adapter && ('adapter' in adapter ? adapter : { adapter, destinations: [parseRef(allowed)] }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  async function post(path, body, status = 200, overrides = {}) {
    const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json' };
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) delete headers[name];
      else headers[name] = value;
    }
    const response = await localFetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + result.error);
    return result;
  }
  return { home, post, info: async () => (await localFetch(origin + '/api/info')).json() };
}

test('disabled apps expose no status or actions', async t => {
  const { post, info } = await workspace(t, null);
  assert.equal((await info()).integration, null);
  for (const route of routes)
    assert.deepEqual(await post(prefix + route, {}, 404), { error: 'Connected apps are not configured.' });
});

test('status exposes only provider metadata and configured refs', async t => {
  const { info } = await workspace(t);
  const result = await info();
  assert.deepEqual(result.integration, { provider: 'fake', label: 'Fake', destinations: [destination] });
  assert.doesNotMatch(JSON.stringify(result), /COMPOSIO/);
});

for (const key of ['', 'invalid']) test('environment defaults to disabled with ' + (key ? 'invalid' : 'missing') + ' key', async t => {
  const { info } = await workspace(t, 'env', key);
  assert.equal((await info()).integration, null);
});

test('every connected action requires the Studio POST guards', async t => {
  const { post } = await workspace(t);
  for (const route of routes)
    for (const headers of [{ 'x-casewright': null }, { origin: 'https://example.org' }, { 'content-type': 'text/plain' }])
      await post(prefix + route, {}, 403, headers);
});

test('intake screens untrusted text without creating requests', async t => {
  const { post } = await workspace(t, fakeAdapter({
    'CW-1': { title: 'Checkout', body: 'Try\n  again' },
    'CW-2': { title: 'Private', body: 'password=Hunter2xyz' },
  }));
  const list = () => post('/api/requests/list', {});
  const before = await list();
  assert.deepEqual(await post(prefix + 'intake', { source: 'cw-1' }), {
    source: { kind: 'linear', ref: 'CW-1' }, text: 'Checkout — Try again',
  });
  assert.deepEqual(await post(prefix + 'intake', { source: 'CW-2' }, 400), { error: integrationErrors.secret });
  await post(prefix + 'intake', { source: 'CW-1', extra: true }, 400);
  assert.deepEqual(await list(), before);
});

test('only one connected request can run at a time', async t => {
  const fake = fakeAdapter();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let busy = false;
  fake.fetchItem = async () => {
    if (busy) return { title: 'Busy', body: '' };
    busy = true;
    started.resolve(true);
    await release.promise;
    return { title: 'Check', body: 'cart' };
  };
  const { post } = await workspace(t, fake);
  const first = post(prefix + 'intake', { source: destination });
  await started.promise;
  try {
    assert.deepEqual(await post(prefix + 'intake', { source: destination }, 409),
      { error: 'Another connected-app request is in progress.' });
  } finally {
    release.resolve(true);
    await first;
  }
});

const summary = '# Proof Pack\nCheckout passed.';
async function bundle(t, fake = fakeAdapter(), allowed = destination) {
  return { fake, ...await seedProof(await workspace(t, fake, '', allowed), allowed) };
}

async function seedProof({ home, post }, allowed) {
  const proofs = proofStore(join(home, '.casewright'));
  const { id, dir } = await proofs.create();
  await proofs.write(id, 'summary.md', summary);
  const input = { proofId: id, destination: allowed };
  const review = (status = 200, changes = {}) => post(prefix + 'deliver-confirm', { ...input, ...changes }, status);
  const rewrite = value => writeFile(join(dir, 'summary.md'), value);
  return { review, rewrite, post, input };
}

test('review returns only the screened summary for a configured destination without sending', async t => {
  const { fake, review, rewrite } = await bundle(t);
  const result = await review();
  assert.match(result.confirmation, /^[a-f0-9-]{36}$/);
  assert.deepEqual(result, { confirmation: result.confirmation, destination, text: summary });
  assert.deepEqual(await review(403, { destination: 'CW-2' }), { error: integrationErrors.destination });
  assert.deepEqual(await review(404, { proofId: randomUUID() }), { error: 'Proof pack unavailable or expired.' });
  for (const text of ['test-local-secret-244', '[REDACTED]']) {
    await rewrite(text);
    assert.deepEqual(await review(400), { error: integrationErrors.summarySecret });
  }
  assert.deepEqual(fake.sent, []);
});

test('only an explicit matching confirmation sends the reviewed text once', async t => {
  const { fake, post, review, input } = await bundle(t);
  const { confirmation, text } = await review();
  const body = { ...input, confirmation, confirm: true };
  for (const change of [{ confirm: undefined }, { confirm: false }, { destination: 'CW-2' },
    { proofId: randomUUID() }, { confirmation: randomUUID() }, { text: 'replacement' }])
    assert.deepEqual(await post(prefix + 'deliver', { ...body, ...change }, 403),
      { error: 'Review and confirm this delivery again.' });
  assert.deepEqual(fake.sent, []);
  assert.deepEqual(await post(prefix + 'deliver', body), { delivered: true, destination });
  await post(prefix + 'deliver', body, 403);
  assert.deepEqual(fake.sent, [{ ref: destination, body: text }]);
});

test('changed summaries require fresh review', async t => {
  const { fake, post, review, input, rewrite } = await bundle(t);
  const body = { ...input, confirmation: (await review()).confirmation, confirm: true };
  await rewrite('Checkout failed.');
  assert.deepEqual(await post(prefix + 'deliver', body, 409), { error: 'The summary changed. Review it again.' });
  await post(prefix + 'deliver', body, 403);
  assert.deepEqual(fake.sent, []);
});

test('adapter failures are sanitized and consume confirmation', async t => {
  const fake = fakeAdapter();
  fake.postComment = async () => { throw new Error('private detail'); };
  const { post, review, input } = await bundle(t, fake);
  const body = { ...input, confirmation: (await review()).confirmation, confirm: true };
  assert.deepEqual(await post(prefix + 'deliver', body, 502), { error: integrationErrors.unavailable });
  await post(prefix + 'deliver', body, 403);
});

test('only the latest sixteen confirmations remain usable', async t => {
  const { post, review, input, fake } = await bundle(t);
  const oldest = await review();
  for (let i = 0; i < 16; i++) await review();
  await post(prefix + 'deliver', { ...input, confirmation: oldest.confirmation, confirm: true }, 403);
  assert.deepEqual(fake.sent, []);
});

test('Jira intake and confirmed delivery use the canonical allowlisted reference', async t => {
  const ref = 'jira:PROJ-7';
  const fake = fakeAdapter({ [ref]: { title: 'Checkout', body: 'Try again' } });
  const { post, review, input } = await bundle(t, fake, ref);
  const result = await post(prefix + 'intake', { source: 'jira:proj-7' });
  assert.deepEqual(result.source, { kind: 'jira', ref });
  assert.deepEqual(await review(403, { destination: 'jira:PROJ-8' }), { error: integrationErrors.destination });
  const { confirmation } = await review();
  assert.deepEqual(fake.sent, []);
  await post(prefix + 'deliver', { ...input, confirmation, confirm: true });
  assert.deepEqual(fake.sent, [{ ref, body: summary }]);
});

test('Composio Jira delivery requires a fresh review for each attempt', async t => {
  const ref = 'jira:PROJ-7';
  const calls = [];
  const request = async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return Response.json({ successful: calls.length === 1 });
  };
  const { integration } = integrationFromEnv({
    COMPOSIO_API_KEY: 'synthetic-composio-key', CASEWRIGHT_COMPOSIO_USER_ID: 'studio',
    CASEWRIGHT_COMPOSIO_DESTINATIONS: ref,
  }, request);
  assert.ok(integration);
  const { post, review, input } = await seedProof(await workspace(t, integration), ref);
  assert.deepEqual(await review(403, { destination: 'jira:PROJ-8' }), { error: integrationErrors.destination });
  const result = await review();
  assert.deepEqual(result, { confirmation: result.confirmation, destination: ref, text: summary });
  assert.equal(calls.length, 0);

  const body = { ...input, confirmation: result.confirmation, confirm: true };
  const again = { error: 'Review and confirm this delivery again.' };
  assert.deepEqual(await post(prefix + 'deliver', body), { delivered: true, destination: ref });
  assert.deepEqual(await post(prefix + 'deliver', body, 403), again);
  assert.deepEqual(calls, [['https://backend.composio.dev/api/v3.1/tools/execute/JIRA_ADD_COMMENT', {
    user_id: 'studio', version: 'latest', arguments: { issue_id_or_key: 'PROJ-7', comment: summary },
  }]]);

  const retry = { ...body, confirmation: (await review()).confirmation };
  assert.deepEqual(await post(prefix + 'deliver', retry, 502), { error: integrationErrors.unavailable });
  assert.deepEqual(await post(prefix + 'deliver', retry, 403), again);
  assert.equal(calls.length, 2);
});

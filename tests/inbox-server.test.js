import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import { makeServer } from '../src/server.js';

/** @param {import('node:test').TestContext} t */
async function workspace(t) {
  const outbound = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const origin = 'http://127.0.0.1:' + port;
  return async function post(path, body = {}, status = 200, overrides = {}) {
    const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json', ...overrides };
    if (headers['x-casewright'] === null) delete headers['x-casewright'];
    const req = request(origin + '/api/' + path, { method: 'POST', headers, agent: false });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    const text = (await res.setEncoding('utf8').toArray()).join('');
    assert.equal(res.statusCode, status, path);
    return JSON.parse(text);
  };
}

test('Studio queues three drafts with distinct inbox ids', async t => {
  const post = await workspace(t);
  const ids = new Set();
  for (const title of ['First', 'Second', 'Third']) {
    const result = await post('proposals', { plan: { ...plan, title } }, 202);
    assert.equal(result.queued, true);
    assert.match(result.id, /^[0-9a-f-]{36}$/);
    ids.add(result.id);
  }
  assert.equal(ids.size, 3);
});

test('polling loads oldest first and lists loaded summaries newest first', async t => {
  const post = await workspace(t);
  const drafts = [];
  for (const title of ['One', 'Two', 'Three']) {
    const draft = { ...plan, title };
    const { id } = await post('proposals', { plan: draft }, 202);
    drafts.push({ id, plan: draft });
  }
  for (const [index, draft] of drafts.entries())
    assert.deepEqual(await post('proposals/take'), { ...draft, pending: 2 - index });
  assert.deepEqual(await post('proposals/take'), { pending: 0 });
  const { items } = await post('inbox/list');
  assert.deepEqual(items.map(item => item.id), drafts.reverse().map(draft => draft.id));
  for (const item of items) {
    assert.equal(item.status, 'loaded');
    assert.ok(!('plan' in item));
  }
});

test('load opens and reopens a draft by id', async t => {
  const post = await workspace(t);
  const { id } = await post('proposals', { plan }, 202);
  const { item } = await post('inbox/load', { id });
  assert.equal(item.status, 'loaded');
  assert.equal(item.id, id);
  assert.deepEqual(item.plan, plan);
  assert.deepEqual(await post('inbox/load', { id }), { item });
  assert.deepEqual(await post('inbox/load', { id: crypto.randomUUID() }, 404),
    { error: 'Unknown approval inbox item.' });
  assert.deepEqual(await post('inbox/load', { id: 'bad' }, 400), { error: 'Choose an inbox item.' });
});

test('discard closes pending and loaded drafts and returns only a summary', async t => {
  const post = await workspace(t);
  for (const load of [false, true]) {
    const { id } = await post('proposals', { plan }, 202);
    if (load) await post('inbox/load', { id });
    const { item } = await post('inbox/discard', { id });
    assert.equal(item.id, id);
    assert.equal(item.status, 'discarded');
    assert.ok(!('plan' in item));
    for (const route of ['inbox/load', 'inbox/discard'])
      assert.deepEqual(await post(route, { id }, 409), { error: 'This inbox item is no longer open.' });
  }
});

test('only a plan is accepted and invalid or sensitive proposals stay out of the inbox', async t => {
  const post = await workspace(t);
  for (const body of [{ plan, reviewed: true }, { reviewed: true }])
    assert.deepEqual(await post('proposals', body, 400), { error: 'Send only a plan.' });
  for (const changes of [{ steps: plan.steps.slice(0, 1) }, { title: 'token=abc' }]) {
    const result = await post('proposals', { plan: { ...plan, ...changes } }, 400);
    assert.doesNotMatch(JSON.stringify(result), /token=abc/);
  }
  assert.deepEqual(await post('inbox/list'), { items: [] });
});

test('inbox routes require Studio headers and loopback host', async t => {
  const post = await workspace(t);
  for (const route of ['inbox/list', 'inbox/load', 'inbox/discard']) {
    for (const headers of [{ 'x-casewright': null }, { origin: 'https://other.test' }, { host: 'other.test' }])
      await post(route, {}, 403, headers);
  }
});

test('a full inbox accepts another draft only after a discard', async t => {
  const post = await workspace(t);
  for (let i = 0; i < 20; i++) await post('proposals', { plan }, 202);
  const { id } = await post('proposals/take');
  assert.deepEqual(await post('proposals', { plan }, 409),
    { error: 'The approval inbox is full. Review pending drafts in Studio.' });
  await post('inbox/discard', { id });
  await post('proposals', { plan }, 202);
});

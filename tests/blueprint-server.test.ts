import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { blueprintDigest, blueprintMarkdown } from '../src/blueprint.js';
import { makeServer } from '../src/server.js';
import example from '../examples/blueprint.json' with { type: 'json' };
import plan from '../examples/sample.json' with { type: 'json' };

const trusted = 'https://mac.tailnet.ts.net';
const edited = { ...example, title: 'Edited after approval' };

async function studio(t: TestContext) {
  const server = makeServer(':memory:', undefined, undefined, undefined, undefined, undefined, trusted);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const host = '127.0.0.1:' + port;

  // fetch cannot set Host, so send requests directly.
  async function call(path: string, data: object, headers: Record<string, string | undefined> = {}, method = 'POST') {
    const all = { host, origin: 'http://' + host, 'x-casewright': 'studio', 'content-type': 'application/json', ...headers };
    const sent = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
    const req = request({ host: '127.0.0.1', port, path, method, headers: sent });
    req.end(method === 'GET' ? undefined : JSON.stringify(data));
    const [res] = await once(req, 'response');
    let text = '';
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode as number, body: JSON.parse(text) };
  }
  return call;
}

test('review returns the normalized blueprint, findings, digest and Markdown without a token', async t => {
  const call = await studio(t);
  const reordered = Object.fromEntries(Object.entries(example).reverse());
  const { status, body } = await call('/api/blueprint/review', { blueprint: reordered });
  assert.equal(status, 200);
  assert.equal(JSON.stringify(body.blueprint), JSON.stringify(example));
  assert.deepEqual(body, {
    blueprint: example, findings: [], digest: blueprintDigest(example), markdown: blueprintMarkdown(example),
  });
});

test('review reports findings and rejects an invalid blueprint', async t => {
  const call = await studio(t);
  const draft = await call('/api/blueprint/review', { blueprint: { ...example, seams: [] } });
  assert.equal(draft.status, 200);
  assert.ok(draft.body.findings.length > 0);
  assert.equal((await call('/api/blueprint/review', {})).status, 400);
  // Approval state inside an imported document is an unknown field.
  const smuggled = await call('/api/blueprint/review', { blueprint: { ...example, approved: true, token: 'x' } });
  assert.equal(smuggled.status, 400);
  assert.match(smuggled.body.error, /unknown field/);
  assert.equal((await call('/api/blueprint/unknown', { blueprint: example })).status, 404);
});

test('approval requires a completed review, the reviewed digest and no findings', async t => {
  const call = await studio(t);
  const digest = blueprintDigest(example);
  const approve = (data: object) => call('/api/blueprint/approve', { blueprint: example, digest, reviewed: true, ...data });
  for (const reviewed of [undefined, false, 'true']) assert.equal((await approve({ reviewed })).status, 400);
  for (const stale of [{ digest: undefined }, { digest: [digest] }, { digest: 'f'.repeat(64) }, { blueprint: edited }]) {
    const { status, body } = await approve(stale);
    assert.equal(status, 409);
    assert.deepEqual(Object.keys(body), ['error']);
  }
  const gaps = { ...example, seams: [] };
  assert.equal((await approve({ blueprint: gaps, digest: blueprintDigest(gaps) })).status, 409);

  const first = await approve({});
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ['token']);
  assert.match(first.body.token, /^[a-f0-9-]{36}$/);
  assert.notEqual((await approve({})).body.token, first.body.token);
});

type Call = Awaited<ReturnType<typeof studio>>;
async function approved(call: Call): Promise<string> {
  const { body: { digest } } = await call('/api/blueprint/review', { blueprint: example });
  const { status, body } = await call('/api/blueprint/approve', { blueprint: example, digest, reviewed: true });
  assert.equal(status, 200);
  return body.token;
}

test('export returns the approved JSON and Markdown only for the approved version', async t => {
  const call = await studio(t);
  const exported = (data: object) => call('/api/blueprint/export', { blueprint: example, ...data });
  const digest = blueprintDigest(example);
  // Review alone grants nothing, and neither does its digest.
  await call('/api/blueprint/review', { blueprint: example });
  for (const token of [undefined, null, digest, 'unknown'])
    assert.equal((await exported({ token, digest, reviewed: true, approved: true })).status, 403);

  const token = await approved(call);
  assert.deepEqual(await exported({ token }), {
    status: 200, body: { blueprint: example, markdown: blueprintMarkdown(example) },
  });
  const refused = await exported({ token, blueprint: edited });
  assert.equal(refused.status, 403);
  assert.deepEqual(Object.keys(refused.body), ['error']);
  assert.equal((await exported({ token: [token] })).status, 403);

  const restarted = await studio(t);
  assert.equal((await restarted('/api/blueprint/export', { blueprint: example, token })).status, 403);
});

test('the store keeps the 64 most recent approvals', async t => {
  const call = await studio(t);
  const tokens: string[] = [];
  for (let i = 0; i < 65; i++) tokens.push(await approved(call));
  const statuses = [];
  for (const token of [tokens[0], tokens[1], tokens[64]])
    statuses.push((await call('/api/blueprint/export', { blueprint: example, token })).status);
  assert.deepEqual(statuses, [403, 200, 200]);
});

test('plan and blueprint tokens are not interchangeable', async t => {
  const call = await studio(t);
  const plans = await call('/api/approve', { plan, reviewed: true });
  assert.equal(plans.status, 200);
  assert.equal((await call('/api/blueprint/export', { blueprint: example, token: plans.body.token })).status, 403);
  // Every route that acts on a plan shares this token check. This one starts no run.
  assert.deepEqual(await call('/api/local-confirm', { plan, token: await approved(call) }), {
    status: 403, body: { error: 'Review and approve this version first.' },
  });
});

test('blueprint routes keep the existing request boundary', async t => {
  const call = await studio(t);
  const token = await approved(call);
  const digest = blueprintDigest(example);
  const data = { blueprint: example, digest, reviewed: true, token };
  const { host } = new URL(trusted);
  for (const action of ['review', 'approve', 'export']) {
    const path = '/api/blueprint/' + action;
    for (const headers of [
      { host: 'other.example.test' }, { origin: 'https://evil.test' }, { origin: undefined },
      { 'x-casewright': undefined }, { 'content-type': 'text/plain' },
      { host }, { origin: trusted }, { host, origin: 'https://evil.test' },
    ]) assert.equal((await call(path, data, headers)).status, 403, action + JSON.stringify(headers));
    // Studio answers GET for unknown pages with 404, as it does for its other POST routes.
    assert.equal((await call(path, {}, {}, 'GET')).status, 404);
    assert.equal((await call(path, data, {}, 'PUT')).status, 405);
    assert.equal((await call(path, { blueprint: 'x'.repeat(256 * 1024) })).status, 413);
    assert.equal((await call(path, data, { host, origin: trusted })).status, 200);
  }
});

test('the view module and example are served on exact paths under the default policy', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  for (const [path, type] of [['/blueprint.js', 'text/javascript'], ['/blueprint-sample.json', 'application/json']]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type);
    assert.equal(response.headers.get('content-security-policy'),
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'");
    const body = await response.text();
    if (path === '/blueprint-sample.json') assert.deepEqual(JSON.parse(body), example);
    assert.equal((await fetch(base + path + '?x=1')).status, 404);
  }
});

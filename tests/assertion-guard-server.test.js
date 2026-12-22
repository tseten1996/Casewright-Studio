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
  return async function post(path, body = {}, status = 200) {
    const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json' };
    const req = request(origin + '/api/' + path, { method: 'POST', headers, agent: false });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    const text = (await res.setEncoding('utf8').toArray()).join('');
    assert.equal(res.statusCode, status, path);
    return JSON.parse(text);
  };
}

async function approvedSample(t) {
  const post = await workspace(t);
  const { token } = await post('approve', { plan, reviewed: true });
  assert.ok(token);
  return { post, baseline: { token } };
}

test('an unchanged approved plan needs no weakening sign-off', async t => {
  const { post, baseline } = await approvedSample(t);
  const guard = await post('guard', { plan, baseline });
  assert.equal(guard.weakening, false);
  assert.ok((await post('approve', { plan, baseline, reviewed: true })).token);
});

const weaker = { ...plan, steps: plan.steps.slice(0, -1) };

test('removing an assertion needs sign-off for exactly the reported change', async t => {
  const { post, baseline } = await approvedSample(t);
  const draft = { plan: weaker, baseline, reviewed: true };
  const blocked = await post('approve', draft, 409);
  assert.equal(blocked.error, 'Sign off on weakened assertions before approval.');
  assert.equal(blocked.guard.weakening, true);
  assert.ok(!('token' in blocked));
  assert.deepEqual(blocked.guard, await post('guard', draft));
  const other = await post('guard', { plan, baseline });
  await post('approve', { ...draft, acceptWeakening: other.digest }, 409);
  const signed = await post('approve', { ...draft, acceptWeakening: blocked.guard.digest });
  assert.ok(signed.token);
});

test('unknown or malformed baselines cannot bypass approval', async t => {
  const post = await workspace(t);
  for (const baseline of [{ token: 'unknown' }, {}, null]) {
    const draft = { plan, baseline, reviewed: true };
    assert.equal((await post('guard', draft, 404)).error, 'Approve the baseline version first.');
    assert.ok(!('token' in await post('approve', draft, 409)));
  }
});

test('lint and weakening are reported together and require separate decisions', async t => {
  const { post, baseline } = await approvedSample(t);
  const steps = structuredClone(weaker.steps);
  steps[2].action = 'value';
  steps[2].value = '';
  const draft = { plan: { ...plan, steps }, reviewed: true };
  const plain = await post('approve', draft, 409);
  assert.ok(plain.lint.some(f => f.rule === 'plan/empty-expectation'));
  assert.ok(!('guard' in plain));
  const both = await post('approve', { ...draft, baseline }, 409);
  assert.deepEqual(both.lint, plain.lint);
  assert.equal(both.guard.weakening, true);
  await post('approve', { ...draft, baseline, acceptWeakening: both.guard.digest }, 409);
});

test('sign-off must be a 64-character hexadecimal string', async t => {
  const { post, baseline } = await approvedSample(t);
  for (const acceptWeakening of ['g'.repeat(64), 'a'.repeat(63), 'b'.repeat(65), {}, null]) {
    await post('approve', { plan, baseline, reviewed: true, acceptWeakening }, 400);
  }
});

test('removing all assertions requires both a lint waiver and sign-off', async t => {
  const { post, baseline } = await approvedSample(t);
  const draft = { plan: { ...plan, steps: plan.steps.slice(0, 1) }, reviewed: true, baseline };
  const { lint, guard } = await post('approve', draft, 409);
  assert.equal(lint[0].rule, 'plan/no-assertion');
  assert.equal(guard.weakening, true);
  assert.deepEqual(guard, await post('guard', draft));
  assert.equal(guard.findings.filter(f => f.kind === 'removed-assertion').length, 4);
  assert.equal(guard.rows.filter(row => row.proposed).length, 1);
  const waivers = [{ id: lint[0].id, reason: 'Manual verification of the driver form' }];
  await post('approve', { ...draft, waivers }, 409);
  const { token } = await post('approve', { ...draft, waivers, acceptWeakening: guard.digest });
  assert.ok(token);
  assert.equal((await post('guard', { plan: draft.plan, baseline: { token } })).weakening, false);
});

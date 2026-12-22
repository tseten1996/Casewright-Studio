import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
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
  return async function post(path, body = {}, status = 200, localhost = false) {
    const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json', host: (localhost ? 'localhost' : '127.0.0.1') + ':' + port };
    const req = request(origin + '/api/' + path, { method: 'POST', headers, agent: false });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    const text = (await res.setEncoding('utf8').toArray()).join('');
    assert.equal(res.statusCode, status, path);
    return JSON.parse(text);
  };
}

test('draft lint accepts the sample and checks the loopback host first', async t => {
  const post = await workspace(t);
  const { findings } = await post('lint', { plan });
  assert.deepEqual(findings.filter(f => f.severity === 'blocker'), []);
  await post('lint', {}, 403, true);
});

const draft = { plan: { ...plan, steps: plan.steps.slice(0, 1) }, reviewed: true };

test('approval reports plan and compiled blockers without issuing a token', async t => {
  const post = await workspace(t);
  const result = await post('approve', draft, 409);
  assert.equal(result.error, 'Resolve or waive drift-lint blockers before approval.');
  assert.equal(result.lint[0].rule, 'plan/no-assertion');
  assert.ok(result.lint.some(f => f.rule === 'spec/no-assertion'));
  assert.ok(!('token' in result));
});

test('a reasoned waiver permits preview of the exact assertion-free draft', async t => {
  const post = await workspace(t);
  const { lint } = await post('approve', draft, 409);
  const waivers = [{ id: lint[0].id, reason: 'Manual verification of the driver form' }];
  const { token, code, lint: accepted } = await post('approve', { ...draft, waivers });
  assert.ok(token);
  assert.deepEqual(accepted, lint);
  assert.match(code, /\.click\(\)/);
  assert.doesNotMatch(code, /expect\(/);
  assert.equal((await post('preview', { plan: draft.plan, token })).code, code);
  await post('preview', { plan: { ...draft.plan, title: 'Edited' }, token }, 400);
});

test('short, unrelated and secret waiver reasons cannot authorize approval', async t => {
  const post = await workspace(t);
  const { lint: [{ id }] } = await post('approve', draft, 409);
  await post('approve', { ...draft, waivers: [{ id, reason: 'short' }] }, 409);
  await post('approve', { ...draft, waivers: [{ id: 'unknown', reason: 'Reviewed manually' }] }, 409);
  await post('approve', { ...draft, waivers: [{ id, reason: 'token=abcd1234efgh' }] }, 400);
});

test('approval accepts at most 50 waivers', async t => {
  const post = await workspace(t);
  const waivers = Array(50).fill({ id: 'unknown', reason: 'Reviewed manually' });
  await post('approve', { plan, reviewed: true, waivers });
  await post('approve', { plan, reviewed: true, waivers: [...waivers, waivers[0]] }, 400);
});

test('imports include source lint even when a fixed wait prevents parsing', async t => {
  const post = await workspace(t);
  const source = readFileSync('examples/recording.txt', 'utf8');
  assert.ok(Array.isArray((await post('import', { source })).lint));
  const result = await post('import', { source: 'await page.waitForTimeout(1000);' }, 400);
  assert.ok(result.lint.some(f => f.rule === 'spec/wait-for-timeout' && f.severity === 'blocker'));
});

test('warnings alone allow approval', async t => {
  const post = await workspace(t);
  const negative = { ...plan, steps: [{ ...plan.steps[1], action: 'hidden' }] };
  const { token, lint } = await post('approve', { plan: negative, reviewed: true });
  assert.ok(token);
  assert.ok(lint.some(f => f.severity === 'warning'));
  assert.ok(!lint.some(f => f.severity === 'blocker'));
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { makeServer } from '../src/server.js';

const target = 'http://127.0.0.1:4321';
const plan = { title: 'Demo', url: '/demo', steps: [
  { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
] };

async function workspace(t, runners = {}) {
  const server = makeServer(':memory:', target, undefined, undefined, undefined, undefined, runners);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const origin = 'http://127.0.0.1:' + port;
  async function post(path, body, status = 200) {
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
    return result;
  }
  /** @param {object} [input] */
  async function approved(input = plan) {
    const { token } = await post('approve', { plan: input, reviewed: true });
    return { plan: input, token, k: 3, target: 'demo' };
  }
  return { post, approved, origin };
}

test('eval requires approval for the unchanged plan', async t => {
  const { post, approved } = await workspace(t);
  const body = await approved();
  await post('eval', { ...body, token: undefined }, 403);
  await post('eval', { ...body, token: 'wrong' }, 403);
  await post('eval', { ...body, plan: { ...plan, title: 'Edited' } }, 403);
});

test('demo eval returns three desktop Chromium attempts without traces or raw output', async t => {
  const calls = [];
  const { post, approved, origin } = await workspace(t, { demo: async (...args) => {
    calls.push(args);
    return { passed: calls.length > 1, failedStep: 0, message: 'private', trace: 'private',
      requests: [{ method: 'GET', path: '/private', status: 500, step: null }], durationMs: 42 };
  } });
  const result = await post('eval', { ...await approved(), faulty: true });
  assert.equal(calls.length, 3);
  for (const args of calls)
    assert.deepEqual(args.slice(1), [origin, true, undefined, 'chromium', { width: 1280, height: 720 }]);
  assert.deepEqual(Object.keys(result), ['report']);
  const { report } = result;
  assert.equal(report.k, 3);
  assert.equal(report.attempts.length, 3);
  assert.equal(report.passAtK, true);
  assert.equal(report.passes, 2);
  assert.equal(report.httpErrors.responses, 3);
  assert.deepEqual(report.attempts[0], { attempt: 1, passed: false, durationMs: 42, httpErrors: 1, pageErrors: 0 });
  assert.doesNotMatch(JSON.stringify(result), /private|message|trace|path/);
});

test('eval rejects invalid options before execution', async t => {
  const demo = t.mock.fn();
  const { post, approved } = await workspace(t, { demo });
  const body = await approved();
  for (const k of [0, 11, 2.5, '3']) await post('eval', { ...body, k }, 400);
  await post('eval', { ...body, target: 'remote' }, 400);
  await post('eval', { ...body, faulty: null }, 400);
  assert.equal(demo.mock.callCount(), 0);
});

test('demo eval rejects other origins, data rows and screenshot steps', async t => {
  const demo = t.mock.fn();
  const { post, approved } = await workspace(t, { demo });
  await post('eval', await approved({ ...plan, url: target }), 403);
  const rows = await approved({ ...plan,
    steps: [{ action: 'fill', locator: { by: 'label', name: 'City' }, value: '', parameter: 'City' }, ...plan.steps],
    rows: [{ name: 'West', values: { City: 'Seattle' } }],
  });
  assert.equal((await post('eval', rows, 400)).error, 'Evaluate plans without data rows.');
  const screenshot = await approved({ ...plan, steps: [{ action: 'screenshot', value: 'drivers.png' }] });
  assert.equal((await post('eval', screenshot, 400)).error, 'Evaluate plans without screenshot steps.');
  assert.equal(demo.mock.callCount(), 0);
});

test('local eval consumes one matching confirmation for the entire batch', async t => {
  const calls = [];
  const { post, approved } = await workspace(t, {
    demo: t.mock.fn(), local: async (...args) => {
      calls.push(args);
      return { passed: true, requests: [] };
    },
  });
  const body = { ...await approved({ ...plan, url: target + '/drivers' }), target: 'local', confirm: true };
  await post('eval', body, 403);
  const { confirmation } = await post('local-confirm', body);
  await post('eval', { ...body, confirmation, confirm: false }, 403);
  await post('eval', { ...body, confirmation: 'wrong' }, 403);
  const confirmed = { ...body, confirmation };
  const { report } = await post('eval', confirmed);
  assert.equal(report.passes, 3);
  await post('eval', confirmed, 403);
  assert.equal(calls.length, 3);
  for (const [, origin, signal, timeout, traces, viewport] of calls) {
    assert.equal(origin, target);
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual([timeout, traces, viewport], [undefined, undefined, { width: 1280, height: 720 }]);
  }
});

test('an active eval excludes other runs and cancellation stops remaining attempts', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { post, approved } = await workspace(t, { demo: async () => {
    started.resolve(true);
    await finish.promise;
    return { passed: true };
  } });
  const body = { ...await approved(), k: 5 };
  const pending = post('eval', body);
  await started.promise;
  try {
    await post('cancel', { token: 'wrong' }, 409);
    await post('cancel', { token: body.token });
    await post('eval', body, 409);
    await post('run', body, 409);
  } finally {
    finish.resolve(true);
  }
  const { report } = await pending;
  assert.equal(report.cancelled, true);
  assert.equal(report.attempts.length, 1);
  await post('cancel', { token: body.token }, 409);
  await post('eval', { ...body, k: 1 });
});

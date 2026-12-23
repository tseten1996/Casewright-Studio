import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { makeServer } from '../src/server.js';

const plan = { title: 'Demo', url: '/demo', steps: [
  { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
] };

async function workspace(t, runners = {}, target = '', file = ':memory:') {
  const server = makeServer(file, target,
    async (_plan, _base, faulty) => ({ passed: !faulty, message: 'private' }),
    undefined, undefined, undefined, runners);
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

function scan(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!['token', 'confirmation', 'proofConfirmation', 'proposal', 'id'].includes(key));
    scan(child);
  }
}

async function dashboard(origin, name) {
  const response = await fetch(origin + '/api/dashboard/' + name);
  assert.equal(response.status, 200);
  const data = await response.json();
  scan(data);
  return data;
}

test('only approved evals appear once, with a saved version label when available', async t => {
  const { origin, post, approved } = await workspace(t, { demo: async () => ({ passed: true, message: 'private' }) });
  const body = await approved();
  await post('eval', { ...body, token: 'bad' }, 403);
  await post('eval', body);
  await post('knowledge/save', body);
  await post('eval', body);
  const { evals } = await dashboard(origin, 'evals');
  assert.deepEqual(evals.map(row => row.label), ['Demo', null]);
  assert.equal(evals[0].passes, 3);
  assert.doesNotMatch(JSON.stringify(evals), /private|Drivers/);
  await post('dashboard/evals', {}, 405);
});

test('activity counts both comparison builds and exposes only verdicts from proofs', async t => {
  const { origin, post, approved } = await workspace(t);
  const body = await approved();
  await post('compare', { ...body, browser: 'webkit' });
  const { runs, repairs, proofs } = await dashboard(origin, 'activity');
  assert.deepEqual(runs.map(row => [row.kind, row.browser, row.passed]),
    [['demo', 'webkit', false], ['demo', 'webkit', true]]);
  assert.doesNotMatch(JSON.stringify(runs), /private/);
  assert.deepEqual(repairs, { total: 0, groups: [] });
  assert.deepEqual(proofs, { total: 0, byVerdict: {}, recent: [] });
  await post('dashboard/activity', {}, 405);
});

test('unavailable storage does not interrupt eval or comparison responses', async t => {
  const { post, approved } = await workspace(t, { demo: async () => ({ passed: true }) }, '', '.');
  const body = await approved();
  assert.equal((await post('eval', body)).report.passes, 3);
  assert.equal((await post('compare', body)).outcome, 'difference');
});

test('approved demo and confirmed local runs are recorded separately from proof verdicts', async t => {
  const app = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<ul aria-label="Drivers"><li>A</li></ul>');
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const { port } = /** @type {import('node:net').AddressInfo} */ (app.address());
  const url = 'http://127.0.0.1:' + port;
  const { post, origin, approved } = await workspace(t, {}, url);
  const demo = await approved();
  await post('run', demo);
  const review = await post('proof-confirm', demo);
  const { verdict } = await post('proof', { ...demo, confirmation: review.confirmation });
  const local = { ...await approved({ ...plan, url }), confirm: true };
  const { confirmation } = await post('local-confirm', local);
  await post('local', { ...local, confirmation });
  await post('local', { ...local, confirmation }, 403);
  const { runs, proofs } = await dashboard(origin, 'activity');
  assert.deepEqual(runs.map(row => [row.kind, row.browser]), [['local', 'chromium'], ['demo', 'chromium']]);
  assert.equal(proofs.total, 1);
  assert.deepEqual(proofs.byVerdict, { [verdict.verdict]: 1 });
  assert.deepEqual(Object.keys(proofs.recent[0]).sort(), ['created', 'verdict']);
});

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { validatePlan } from '../src/plan.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import { makeServer } from '../src/server.js';

async function workspace(t, draft = plan, target = undefined) {
  const server = makeServer(':memory:', target, async (_, __, faulty) => ({
    passed: true, durationMs: faulty ? 20 : 10, failedStep: 0, message: 'private', trace: 'private',
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  async function post(path, body, expected = 200, studio = true) {
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(studio && { origin, 'x-casewright': 'studio' }) },
    });
    assert.equal(response.status, expected, path + ' returned ' + response.status);
    return response.json();
  }
  const { id } = await post('proposals', { plan: draft }, 202);
  assert.equal((await post('proposals/take', {})).id, id);
  return { post, id, status: async () => (await post('inbox/status', { id })).item };
}

test('status requires Studio headers and a known UUID and omits the plan', async t => {
  const { post, id, status } = await workspace(t);
  const item = await status();
  assert.equal(item.status, 'loaded');
  assert.ok(!('plan' in item));
  await post('inbox/status', { id }, 403, false);
  await post('inbox/status', { id: '-'.repeat(36) }, 400);
  await post('inbox/status', { id: crypto.randomUUID() }, 404);
  await post('inbox/discard', { id });
  assert.equal((await status()).status, 'discarded');
});

test('only approval of the unchanged draft links its digest', async t => {
  const { post, id, status } = await workspace(t);
  const approve = plan => post('approve', { inboxId: id, reviewed: true, plan });
  assert.ok((await approve({ ...plan, title: 'Edited' })).token);
  assert.equal((await status()).status, 'loaded');
  assert.ok(!('digest' in await status()));
  await approve(plan);
  const digest = createHash('sha256').update(JSON.stringify(validatePlan(plan))).digest('hex');
  assert.equal((await status()).status, 'approved');
  assert.equal((await status()).digest, digest);
});

test('only linked healthy comparisons contribute sanitized summaries', async t => {
  const { post, id, status } = await workspace(t);
  for (const inboxId of [id, undefined]) {
    const { token } = await post('approve', { inboxId, plan, reviewed: true });
    await post('compare', { plan, token, browser: 'firefox' });
    assert.deepEqual((await status()).runs, [{ passed: true, durationMs: 10, browser: 'firefox' }]);
  }
});

test('a confirmed local run contributes a Chromium report', async t => {
  const app = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<h1>Sample</h1>');
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (app.address()).port;
  const draft = { title: 'Sample', url, steps: [
    { action: 'visible', locator: { by: 'role', role: 'heading', name: 'Sample' } },
  ] };
  const { post, id, status } = await workspace(t, draft, url);
  const { token } = await post('approve', { inboxId: id, plan: draft, reviewed: true });
  const input = { plan: draft, token, confirm: true };
  const { confirmation } = await post('local-confirm', input);
  const report = await post('local', { ...input, confirmation });
  assert.deepEqual((await status()).runs, [{ passed: true, browser: 'chromium', durationMs: report.durationMs }]);
});

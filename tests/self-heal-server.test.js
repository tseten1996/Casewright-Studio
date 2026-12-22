import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { makeServer } from '../src/server.js';

test('Studio offers only approved trace repairs and requires consent for remote adapters', async t => {
  const local = globalThis.fetch;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network'); });
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const env = process.env;
  process.env = { ...env };
  t.after(() => { process.env = env; });
  process.env.CASEWRIGHT_AGENT_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'fake-key-205';
  async function bind(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  }
  const target = await bind(createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<label>Item<input></label><button>Store</button>');
  }));
  const origin = await bind(makeServer(':memory:', target));
  async function post(path, data, status = 200) {
    const response = await local(origin + '/api/' + path, {
      method: 'POST', headers: { origin, 'x-casewright': 'studio', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + result.error);
    return result;
  }
  const info = await (await local(origin + '/api/info')).json();
  assert.ok(!JSON.stringify(info).includes('fake-key-205'));
  assert.deepEqual(info.adapters?.map(a => a.id).sort(), ['claude', 'copilot', 'mock', 'openai']);

  const plan = { title: 'Save item', url: target + '/renamed', steps: [
    { action: 'fill', locator: { by: 'label', name: 'Item' }, value: 'Pear' },
    { action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } },
    { action: 'text', locator: { by: 'testId', name: 'saved' }, value: 'Pear' },
  ] };
  const approve = () => post('approve', { plan, reviewed: true });
  const { token } = await approve();
  const input = { plan, token, confirm: true };
  const confirmation = await post('local-confirm', input);
  const run = await post('local', { ...input, ...confirmation });
  assert.equal(run.cause, 'target not found');
  assert.ok(run.trace);
  const request = { plan, token, trace: run.trace, adapter: 'mock' };
  await post('heal', { ...request, token: undefined }, 403);
  await post('heal', { ...request, plan: { ...plan, title: 'Edited' } }, 403);
  for (const change of [{ trace: 'unknown' }, { token: (await approve()).token }]) {
    assert.equal((await post('heal', { ...request, ...change }, 403)).error,
      'Choose a missing target from this approved run.');
  }
  assert.equal((await post('heal', { ...request, adapter: 'nope' }, 400)).error, 'Unknown agent adapter.');
  assert.equal((await post('heal', { ...request, adapter: 'claude' }, 400)).error, 'Agent adapter unavailable.');
  assert.equal((await post('heal', { ...request, adapter: 'openai' }, 403)).error, 'Review the agent request first.');

  const draft = await post('heal', request);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.diff.stepIndex, 1);
  assert.deepEqual(draft.diff.before, plan.steps[1].locator);
  assert.equal(draft.diff.after.name, 'Store');
  const { records } = await post('agent-history', {});
  assert.deepEqual(records.map(record => record.provider), ['mock']);
});

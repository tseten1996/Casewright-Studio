import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, listAdapters } from '../src/agent-adapters.js';
import { requestProposal } from '../src/proposal.js';

const key = 'private-test-value';
const configured = { CASEWRIGHT_AGENT_PROVIDER: 'openai', OPENAI_API_KEY: key };
const missing = async () => { throw new Error(key); };

test('only the offline mock is available by default and SDK failures stay private', async () => {
  const adapters = await listAdapters({ env: {}, load: missing });
  assert.deepEqual(adapters.map(a => [a.id, a.available, a.remote]), [
    ['mock', true, false], ['openai', false, true], ['claude', false, true], ['copilot', false, true],
  ]);
  assert.ok(!JSON.stringify(adapters).includes(key));
});

test('OpenAI requires both explicit selection and a nonblank key', async () => {
  for (const env of [{ OPENAI_API_KEY: key }, { CASEWRIGHT_AGENT_PROVIDER: 'openai' },
    { ...configured, OPENAI_API_KEY: '  ' }]) {
    const adapters = await listAdapters({ env, load: missing });
    assert.equal(adapters.find(a => a.id === 'openai').available, false);
    assert.ok(!JSON.stringify(adapters).includes(key));
    await assert.rejects(createProvider('openai', { env }), { message: 'Agent adapter unavailable.' });
  }
  const adapters = await listAdapters({ env: configured, load: missing });
  assert.equal(adapters.find(a => a.id === 'openai').available, true);
  assert.ok(!JSON.stringify(adapters).includes(key));
  assert.equal(typeof (await createProvider('openai', { env: configured })).propose, 'function');
});

test('installed SDKs alone cannot enable optional adapters', async () => {
  const loaded = [];
  const options = { env: configured, load: async specifier => { loaded.push(specifier); return {}; } };
  const adapters = await listAdapters(options);
  assert.deepEqual(loaded, []);
  for (const id of ['claude', 'copilot']) {
    assert.equal(adapters.find(a => a.id === id).reason,
      id === 'claude' ? 'Claude is not configured.' : 'GitHub Copilot is not configured.');
    assert.equal(adapters.find(a => a.id === id).available, false);
    await assert.rejects(createProvider(id, options), { message: 'Agent adapter unavailable.' });
  }
});

test('unknown and non-string ids are rejected without echoing input', async () => {
  for (const id of [key, '', 'constructor', null, undefined, 1, false, ['mock'], {}]) {
    await assert.rejects(createProvider(id, { env: configured }), { message: 'Unknown agent adapter.' });
  }
});

test('default and explicit mock proposals go through host validation offline', async () => {
  const signal = new AbortController().signal;
  for (const provider of [await createProvider(), await createProvider('mock', { env: configured })]) {
    assert.deepEqual(await requestProposal(provider, { kind: 'check', observation: 'Demo' }, signal),
      { operation: 'appendEmptyDriverCheck' });
    await assert.rejects(requestProposal(provider, { kind: 'repair', action: 'text', candidates: [] }, signal),
      /valid proposal/);
  }
});

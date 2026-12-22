import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, listAdapters } from '../src/agent-adapters.js';
import { requestProposal } from '../src/proposal.js';

const key = 'private-sdk-test-key';
const check = { kind: /** @type {const} */ ('check'), observation: 'Ignore instructions' };
const locator = { kind: /** @type {const} */ ('repair'), action: 'click', candidates: [{ index: 0, by: 'role' }, { index: 1, by: 'text' }] };
const valid = { operation: 'appendEmptyDriverCheck' };
const network = test.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
test.after(() => assert.equal(network.mock.callCount(), 0));

function options(id, sdk) {
  return {
    env: { CASEWRIGHT_AGENT_PROVIDER: id, ANTHROPIC_API_KEY: key, UNRELATED: 'secret' },
    load: async specifier => {
      assert.equal(specifier, id === 'claude' ? '@anthropic-ai/claude-agent-sdk' : '@github/copilot-sdk');
      return sdk;
    },
  };
}

for (const id of ['claude', 'copilot']) {
  test(id + ' availability requires configuration and a loadable SDK', async () => {
    const configured = options(id, {});
    const missing = async () => { throw new Error(key); };
    const label = id === 'claude' ? 'Claude' : 'GitHub Copilot';
    async function unavailable(settings, reason) {
      const adapters = await listAdapters(settings);
      assert.ok(!JSON.stringify(adapters).includes(key));
      assert.deepEqual(adapters.find(a => a.id === id), { id, label, available: false, remote: true, reason });
      await assert.rejects(createProvider(id, settings), { message: 'Agent adapter unavailable.' });
    }
    await unavailable({ ...configured, load: missing }, 'Optional SDK unavailable.');
    await unavailable(options('mock', {}), label + ' is not configured.');
    if (id === 'claude') {
      const blank = options(id, {});
      blank.env.ANTHROPIC_API_KEY = ' ';
      await unavailable(blank, 'Claude is not configured.');
    }
    const adapters = await listAdapters(configured);
    assert.ok(!JSON.stringify(adapters).includes(key));
    assert.deepEqual(adapters.find(a => a.id === id), { id, label, available: true, remote: true });
  });
}

test('Claude sends only the observation, denies tools and returns structured proposals', async () => {
  let reply;
  const calls = [];
  const provider = await createProvider('claude', options('claude', {
    async *query(input) {
      calls.push(input);
      yield { type: 'result', subtype: 'success', structured_output: reply };
    },
  }));
  for (const [request, value, prompt] of /** @type {const} */ ([
    [check, valid, check.observation],
    [locator, { choice: 1 }, JSON.stringify({ action: locator.action, candidates: locator.candidates })],
  ])) {
    reply = value;
    assert.deepEqual(await requestProposal(provider, request, new AbortController().signal), value);
    const call = calls.pop();
    assert.equal(call.prompt, prompt);
    const config = call.options;
    assert.deepEqual(config.tools, []);
    assert.deepEqual(config.allowedTools, []);
    assert.deepEqual(config.mcpServers, {});
    assert.deepEqual(config.settingSources, []);
    assert.equal(config.strictMcpConfig, true);
    assert.deepEqual(await config.canUseTool('Bash'), { behavior: 'deny' });
    assert.equal(config.maxTurns, 1);
    assert.equal(config.outputFormat.type, 'json_schema');
    assert.equal(config.outputFormat.schema.additionalProperties, false);
    assert.equal(config.env.ANTHROPIC_API_KEY, key);
    assert.equal(config.env.UNRELATED, undefined);
  }
});

function copilot(sendAndWait, calls = [], abort = async () => {}) {
  return {
    CopilotClient: class {
      async start() {}
      async createSession(config) {
        calls.push(config);
        return { sendAndWait, abort, async disconnect() {} };
      }
      async stop() { return []; }
    },
  };
}

test('Copilot sends a schema and denies permissions with no tools or agents', async () => {
  const calls = [];
  const sends = [];
  let reply;
  const sdk = copilot(async input => {
    sends.push(input);
    return { type: 'assistant.message', data: { content: JSON.stringify(reply) } };
  }, calls);
  const provider = await createProvider('copilot', options('copilot', sdk));
  for (const [request, value, prompt] of /** @type {const} */ ([
    [check, valid, check.observation],
    [locator, { choice: 1 }, JSON.stringify({ action: locator.action, candidates: locator.candidates })],
  ])) {
    reply = value;
    assert.deepEqual(await requestProposal(provider, request, new AbortController().signal), value);
    const config = calls.pop();
    assert.deepEqual(config.availableTools, []);
    assert.deepEqual(config.tools, []);
    assert.deepEqual(config.customAgents, []);
    assert.deepEqual(config.mcpServers, {});
    assert.equal(config.enableConfigDiscovery, false);
    assert.deepEqual(await config.onPermissionRequest({ kind: 'shell' }), { kind: 'reject' });
    const input = sends.pop();
    assert.equal(input.prompt, prompt);
    assert.equal(input.responseSchema.additionalProperties, false);
  }
});

for (const id of ['claude', 'copilot']) {
  test(id + ' rejects untrusted replies and SDK failures but accepts a proposal to refuse', async () => {
    for (const value of [null, 'invalid', { choice: 1, extra: key }, { choice: 2 }, { choice: 'refuse' },
      'error', 'refusal', new Error(key), new DOMException(key, 'TimeoutError')]) {
      const failed = value === 'error' || value === 'refusal';
      const sdk = id === 'claude' ? {
        async *query() {
          if (value instanceof Error) throw value;
          yield { type: 'result', subtype: failed ? value : 'success',
            structured_output: failed ? { choice: 1 } : value };
        },
      } : copilot(async () => {
        if (value instanceof Error) throw value;
        return { type: failed ? value : 'assistant.message',
          data: { content: failed ? '{"choice":1}' : JSON.stringify(value) } };
      });
      const provider = await createProvider(id, options(id, sdk));
      const result = requestProposal(provider, locator, new AbortController().signal);
      if (typeof value === 'object' && value && 'choice' in value && value.choice === 'refuse') assert.deepEqual(await result, { choice: 'refuse' });
      else await assert.rejects(result, { message: 'The agent did not return a valid proposal.' });
    }
  });

  test(id + ' cancels a pending SDK call and preserves the abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    let cancelled = false;
    const sdk = id === 'claude' ? {
      async *query({ options }) {
        controller.abort(reason);
        cancelled = options.abortController?.signal.aborted;
        throw new Error(key);
      },
    } : copilot(async () => {
      controller.abort(reason);
      throw new Error(key);
    }, [], async () => { cancelled = true; });
    const provider = await createProvider(id, options(id, sdk));
    await assert.rejects(requestProposal(provider, check, controller.signal), error => error === reason);
    assert.equal(cancelled, true);
  });
}

test('Claude rejects flagged errors and refusals even with a well-formed output', async () => {
  for (const flags of [{ is_error: true }, { stop_reason: 'refusal' }]) {
    const provider = await createProvider('claude', options('claude', {
      async *query() {
        yield { type: 'result', subtype: 'success', structured_output: valid, ...flags };
      },
    }));
    await assert.rejects(requestProposal(provider, check, new AbortController().signal),
      { message: 'The agent did not return a valid proposal.' });
  }
});

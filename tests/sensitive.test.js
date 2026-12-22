import assert from 'node:assert/strict';
import test from 'node:test';
import { browserEnvironment, checkSecret, traceSkipReason } from '../src/sensitive.js';
import sample from '../examples/sample.json' with { type: 'json' };

test('trace screening covers the whole plan without echoing flagged text', () => {
  assert.equal(traceSkipReason(sample), undefined);
  for (const [name, value] of [
    ['API key', 'synthetic'],
    ['Result', ' synthetic@example.test '],
    ['synthetic@example.test', 'ordinary'],
    ['Result', 'prefix [redacted] suffix'],
  ]) {
    const step = { action: 'text', locator: { by: 'label', name }, value };
    assert.equal(traceSkipReason({ ...sample, steps: [...sample.steps, step] }),
      'Trace skipped because the plan may contain sensitive data.');
  }
});

test('browser launches omit server credentials without changing the server environment', () => {
  const env = Object.freeze({
    PATH: '/bin',
    MODEL_API_KEY: 'planner',
    OPENAI_API_KEY: 'agent',
    OpenAI_Api_Key: 'mixed-case',
    CASEWRIGHT_GITHUB_TOKEN: 'github',
  });
  assert.deepEqual(browserEnvironment(env), { PATH: '/bin' });
});

test('Composio credentials stay out of browsers and summaries', t => {
  const previous = process.env.COMPOSIO_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = previous;
  });
  const key = 'synthetic-composio-key';
  process.env.COMPOSIO_API_KEY = key;
  assert.deepEqual(browserEnvironment({ COMPOSIO_API_KEY: 'x', composio_api_key: 'y', PATH: '/bin' }), { PATH: '/bin' });
  assert.throws(() => checkSecret('Summary', 'see ' + key), { status: 400 });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { traceSkipReason } from '../src/sensitive.js';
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

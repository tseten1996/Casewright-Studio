import assert from 'node:assert/strict';
import test from 'node:test';
import { localOrigin, checkTarget } from '../src/local-runner.js';
import sample from '../examples/sample.json' with { type: 'json' };

const origin = 'http://127.0.0.1:3000';

test('local target must be an explicit, canonical non-Studio loopback origin', () => {
  assert.equal(localOrigin(origin), origin);
  assert.equal(localOrigin(origin, origin), '');
  for (const invalid of [
    undefined, '', origin + '/', origin + '?x', origin + '#x', 'http://127.0.0.1:65536',
    'http://127.0.0.1:1023', 'http://localhost:3000', 'https://127.0.0.1:3000',
    'http://user@127.0.0.1:3000', 'http://127.1:3000', 'http://192.168.0.1:3000',
  ]) assert.equal(localOrigin(invalid), '');
});

test('only validated plans on the configured port are eligible', () => {
  const plan = { ...sample, url: origin + '/form' };
  assert.deepEqual(checkTarget(plan, origin), plan);
  for (const url of ['/demo', origin + '1/', origin + '/?token=x', origin + '/%74oken/value', 'file:///tmp', origin + '@example.org/'])
    assert.throws(() => checkTarget({ ...plan, url }, origin));
  assert.throws(() => checkTarget({ ...plan, steps: [
    { action: 'fill', locator: { by: 'label', name: 'Item' }, value: 'synthetic@example.test' },
    ...plan.steps,
  ] }, origin), /sensitive/);
});

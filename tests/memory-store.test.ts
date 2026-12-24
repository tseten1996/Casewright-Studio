import assert from 'node:assert/strict';
import test from 'node:test';
import { locatorKey, routeKey, runOutcomes } from '../src/memory-store.js';
import type { PlanLocator, Step } from '../src/plan.js';

const save: PlanLocator = { by: 'role', role: 'button', name: 'Save' };
const store: PlanLocator = { by: 'role', role: 'button', name: 'Store' };
const item: PlanLocator = { by: 'label', name: 'Item' };

const steps: Step[] = [
  { action: 'fill', locator: item, value: 'Pear' },
  { action: 'click', locator: save },
  { action: 'visible', locator: { by: 'text', name: 'Saved' } },
];
const pass = (locator: PlanLocator) => ({ locator, passed: true });
const miss = (locator: PlanLocator) => ({ locator, passed: false });

for (const [cause, expected] of [
  ['target not found', [pass(item), miss(save)]],
  ['target not unique', [pass(item), miss(save)]],
  ['assertion did not match', [pass(item)]],
  ['timed out', [pass(item)]],
  ['blocked network request', [pass(item)]],
  ['unknown', [pass(item)]],
  [undefined, [pass(item)]],
] as const) {
  test('a step that fails with ' + cause + ' records only what the run proved', () => {
    assert.deepEqual(runOutcomes(steps, { passed: false, failedStep: 2, cause }), expected);
  });
}

const repeated: Step[] = [
  { action: 'click', locator: save },
  { action: 'visible', locator: save },
];
const absent: Step[] = [
  { action: 'hidden', locator: item },
  { action: 'count', locator: save, value: '0' },
  { action: 'notCount', locator: store, value: '2' },
];
const missing = { passed: false, cause: 'target not found' };

for (const [name, input, result, expected] of [
  ['a passing run counts each locator once', repeated, { passed: true }, [pass(save)]],
  ['a repeated locator fails if any of its steps failed', repeated, { ...missing, failedStep: 2 }, [miss(save)]],
  ['checks that can pass without an element are ignored', absent, { passed: true }, []],
  ['an ignored check records no failure', absent, { ...missing, failedStep: 3 }, []],
  ['steps without a locator are ignored', [{ action: 'url', path: '/saved' }], { passed: true }, []],
  ['a failure without a step records nothing', steps, missing, []],
  ['a failure before the first step records nothing', steps, { ...missing, failedStep: 0 }, []],
  ['a failure past the last step records nothing', steps, { ...missing, failedStep: 4 }, []],
  ['a fractional step records nothing', steps, { ...missing, failedStep: 1.5 }, []],
] as [string, Step[], Parameters<typeof runOutcomes>[1], unknown[]][]) {
  test(name, () => assert.deepEqual(runOutcomes(input, result), expected));
}

test('locator keys ignore field order and separate every targeting field', () => {
  assert.equal(locatorKey({ name: 'Save', role: 'button', by: 'role' }), locatorKey(save));
  assert.match(locatorKey(save), /^[a-f0-9]{64}$/);
  const scoped: PlanLocator = { ...save, container: { role: 'row', hasText: 'Pear' } };
  assert.equal(new Set([save, store, scoped, { ...save, position: 1 }].map(locatorKey)).size, 4);
});

test('a route key is the start URL and rejects possible secrets', () => {
  for (const url of ['/demo', 'http://127.0.0.1:4321/items']) assert.equal(routeKey(url), url);
  for (const url of [
    '/other', 'http://127.0.0.1:4321/items?q=1', 'http://user:pass@127.0.0.1:4321/',
    'http://127.0.0.1:4321/token/abc12345', 'http://127.0.0.1:4321/sk-abcdefghijklmnop',
  ]) assert.throws(() => routeKey(url), url);
});

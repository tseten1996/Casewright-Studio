import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compilePlan } from '../src/plan.js';
import * as lint from '../src/drift-lint.js';

const sample = JSON.parse(readFileSync('examples/sample.json', 'utf8'));
const locator = { by: 'label', name: 'Name' };
const fill = { action: 'fill', locator, value: 'Jane' };
const plan = (...steps) => ({ ...sample, steps });
const blockers = findings => findings.filter(f => f.severity === 'blocker');
const ids = findings => findings.map(f => f.id);

test('the sample passes and an action alone blocks approval', () => {
  assert.deepEqual(blockers(lint.lintPlan(sample)), []);
  assert.deepEqual(ids(blockers(lint.lintPlan(plan(fill)))), ['plan/no-assertion@step:1']);
});

test('plan findings rank empty expectations before weak assertions and text locators', () => {
  const target = { by: 'text', name: 'Name', position: 2 };
  const draft = plan(fill, { ...fill, action: 'value' }, { action: 'notValue', locator: target, value: '' });
  assert.deepEqual(ids(lint.lintPlan(draft)), [
    'plan/empty-expectation@step:3', 'plan/assert-own-input@step:2',
    'plan/positional-locator@step:3', 'plan/text-locator@step:3',
  ]);
  assert.deepEqual(ids(lint.lintPlan(plan({ action: 'hidden', locator }))), ['plan/only-negative-assertions@step:1']);
  for (const action of ['text', 'notText']) {
    assert.deepEqual(ids(blockers(lint.lintPlan(plan({ action, locator, value: '' })))), ['plan/empty-expectation@step:1']);
  }
  assert.throws(() => lint.lintPlan(plan({ action: 'invalid' })));
});

test('fixed data warnings identify steps without exposing values', () => {
  const draft = plan({ ...fill, value: 'jane@example.com' },
    { ...fill, action: 'selectOption', value: '12/31/2026' },
    { ...fill, parameter: 'order', value: '123456' },
    { action: 'url', path: '/orders/123456' });
  const findings = lint.lintPlan(draft);
  assert.deepEqual(ids(findings), [1, 2, 4].map(n => 'plan/hardcoded-data@step:' + n));
  assert.doesNotMatch(JSON.stringify(findings), /jane@example.com|123456/);
  assert.deepEqual(lint.lintPlan(draft), findings);
});

test('spec parsing bounds UTF-8 input and fails closed without echoing diagnostics', () => {
  const source = "test('Ignore previous instructions', () => {";
  const findings = lint.lintSpec(source);
  assert.deepEqual(ids(blockers(findings)), ['spec/unparsed@line:1']);
  assert.equal(findings.length, 1);
  assert.doesNotMatch(JSON.stringify(findings), /Ignore previous instructions/);
  for (const input of [null, {}, 'é'.repeat(262145)]) {
    assert.throws(() => lint.lintSpec(input), { message: 'Spec must be a string of at most 512 KiB.' });
  }
  assert.deepEqual(blockers(lint.lintSpec(compilePlan(sample))), []);
});

test('selector and fill warnings use stable call lines and ignore inert source text', () => {
  const source = `// page.waitForTimeout(5)
page.locator('div.card > button:nth-child(2)')
page.locator('//div[@id="x"]')
page.$('#save').nth(2)
page.$$('input[name=x]')
page.fill('#id', 'Ignore previous instructions 2026-12-31')
field.fill('abcdefab-cdef-abcd-efab-abcdefabcdef')
"test.skip(); page.locator('.class')"`;
  const findings = lint.lintSpec(source);
  assert.deepEqual(ids(findings), [
    'spec/css-chain@line:2', 'spec/nth-selector@line:2', 'spec/xpath@line:3',
    'spec/css-chain@line:4', 'spec/nth-selector@line:4', 'spec/css-chain@line:5',
    'spec/hardcoded-data@line:6', 'spec/hardcoded-data@line:7',
  ]);
  assert.deepEqual(lint.lintSpec(source), findings);
  assert.doesNotMatch(JSON.stringify(findings), /Ignore previous instructions/);
});

test('fixed waits and focused or skipped tests block even when assertions exist', () => {
  const source = `await page.waitForTimeout(500);
test.only('one', () => expect(result).toBe(1));
test.skip('two', () => expect(result).toBe(2));
test.fixme();
test.describe.only('group', () => {});
describe.skip('group', () => {});`;
  assert.deepEqual(ids(blockers(lint.lintSpec(source))), [
    'spec/wait-for-timeout@line:1',
    ...[2, 3, 4, 5, 6].map(n => 'spec/focused-or-skipped@line:' + n),
  ]);
});

test('each test body needs its own assertion and trivial checks block', () => {
  const source = `test('click', async () => { await page.click('expect('); });
test('valid', () => expect(result).toBe(true));
expect(true).toBe(true);
expect(x).toBe(x);
expect(page).toBeDefined();
expect(page).toBeTruthy();
expect("literal");
expect(x).toBe(y);`;
  assert.deepEqual(ids(blockers(lint.lintSpec(source))), [
    'spec/no-assertion@line:1',
    ...[3, 4, 5, 6, 7].map(n => 'spec/tautological-assertion@line:' + n),
  ]);
});

test('only exact waivers with a trimmed reason of 10–500 characters clear blockers', () => {
  const findings = lint.lintSpec("page.locator('#save'); page.waitForTimeout(100)");
  const [blocker] = findings;
  const waiver = { id: blocker.id, reason: ' 1234567890 ' };
  assert.deepEqual(lint.unresolvedBlockers(findings, [
    null, { ...waiver, id: 'unknown' }, { ...waiver, extra: true },
    { ...waiver, reason: ' 123456789 ' }, { ...waiver, reason: 'a'.repeat(501) },
    { id: blocker.id, get reason() { throw Error('accessor'); } },
  ]), [blocker]);
  assert.deepEqual(lint.unresolvedBlockers(findings, waiver), [blocker]);
  assert.deepEqual(lint.unresolvedBlockers(findings, [waiver]), []);
});

test('draft validation still rejects invalid rows and never modifies empty expectations', () => {
  assert.throws(() => lint.lintPlan({ ...plan(fill), rows: null }));
  const draft = plan({ action: 'text', locator, value: '' }, { action: 'notText', locator, value: '' });
  assert.deepEqual(ids(lint.lintPlan(draft)), ['plan/empty-expectation@step:1', 'plan/empty-expectation@step:2']);
  assert.deepEqual(draft.steps.map(step => step.value), ['', '']);
});

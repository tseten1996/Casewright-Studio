import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../examples/sample.json' with { type: 'json' };
import { guardPlan, guardSpec } from '../src/assertion-guard.js';

const plan = { ...sample, steps: sample.steps.slice(0, 3) };

test('identical plans have stable digests and safe aligned summaries', () => {
  const input = { ...plan, title: 'token=abcd1234efgh' };
  const result = guardPlan(input, input);
  assert.deepEqual(result.rows.map(row => row.kind), ['same', 'same', 'same']);
  assert.deepEqual(result.findings, []);
  assert.equal(result.weakening, false);
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  assert.equal(result.digest, guardPlan(input, structuredClone(input)).digest);
  assert.doesNotMatch(JSON.stringify(result), /abcd1234efgh|Enter a license/);
});

test('step alignment distinguishes removals from additions', () => {
  const shorter = { ...plan, steps: plan.steps.slice(0, 2) };
  const removed = guardPlan(plan, shorter);
  assert.equal(removed.rows.at(-1).kind, 'removed');
  assert.equal(removed.findings[0].kind, 'removed-assertion');
  assert.equal(removed.weakening, true);
  const added = guardPlan(shorter, plan);
  assert.equal(added.findings[0].kind, 'added-assertion');
  assert.equal(added.weakening, false);
  const fill = { action: 'fill', locator: { by: 'label', name: 'Driver' }, value: 'Alex' };
  const longer = { ...plan, steps: [fill, ...plan.steps] };
  assert.equal(guardPlan(longer, plan).findings[0].kind, 'removed-step');
  assert.equal(guardPlan(longer, plan).weakening, true);
  assert.equal(guardPlan(plan, longer).findings[0].severity, 'notice');
});

test('replacement severity follows the action and digests bind hidden values', () => {
  const changed = structuredClone(plan);
  changed.steps[2].value = 'Updated message';
  const result = guardPlan(plan, changed);
  assert.equal(result.findings[0].kind, 'changed-assertion');
  assert.equal(result.weakening, true);
  assert.doesNotMatch(JSON.stringify(result), /Updated message|Enter a license/);
  changed.steps[2].value = 'Another message';
  assert.notEqual(result.digest, guardPlan(plan, changed).digest);
  const renamed = structuredClone(plan);
  renamed.steps[0].locator.name = 'Submit';
  const notice = guardPlan(plan, renamed);
  assert.equal(notice.rows[0].kind, 'changed');
  assert.deepEqual(notice.findings.map(f => f.kind), ['changed-step']);
  assert.equal(notice.weakening, false);
  renamed.steps[2].locator.name = 'Error';
  assert.equal(guardPlan(plan, renamed).weakening, true);
});

test('removing a named data row weakens coverage', () => {
  const input = structuredClone(plan);
  Object.assign(input.steps[2], { parameter: 'message' });
  const result = guardPlan({ ...input, rows: [{ name: 'blank', values: { message: 'Missing' } }] }, input);
  assert.equal(result.findings[0].kind, 'removed-row');
  assert.equal(result.weakening, true);
});

test('invalid inputs throw fixed errors and malformed specs fail closed', () => {
  for (const input of [null, { ...plan, title: 'x'.repeat(161) }])
    assert.throws(() => guardPlan(plan, input), /^Error: Invalid plan$/);
  for (const input of [42, 'é'.repeat(262145)])
    assert.throws(() => guardSpec(input, ''), /^Error: Invalid spec$/);
  for (const pair of [['test(', ''], ['', 'test(']]) {
    const result = guardSpec(pair[0], pair[1]);
    assert.equal(result.weakening, true);
    assert.deepEqual(result.findings.map(f => f.kind), ['removed-test']);
  }
});

const spec = "test('save', async () => {\n  await expect(status).toHaveText('Saved');\n});";

test('specs align tests by title and report missing tests and expectations by line', () => {
  const other = "test('cancel', () => {});";
  const removed = guardSpec(other + '\n' + spec, other);
  assert.equal(removed.weakening, true);
  assert.equal(removed.findings[0].kind, 'removed-test');
  assert.equal(removed.findings[0].baseline.index, 2);
  assert.deepEqual(removed.rows.map(row => row.kind), ['same', 'removed']);
  const reordered = guardSpec(other + spec, spec + other);
  assert.deepEqual(reordered.findings, []);
  const fewer = guardSpec(spec, "test('save', () => {});");
  assert.equal(fewer.findings[0].kind, 'removed-expect');
  assert.equal(fewer.findings[0].baseline.index, 2);
});

test('changed matchers, arguments and soft replacements weaken the corresponding expect', () => {
  for (const [source, kind] of [
    [spec.replace("toHaveText('Saved')", "toContainText('Sav')"), 'changed-assertion'],
    [spec.replace('Saved', 'Other'), 'changed-assertion'],
    [spec.replace('expect', 'expect.soft'), 'soft-assertion'],
  ]) {
    const result = guardSpec(spec, source);
    assert.equal(result.weakening, true);
    assert.equal(result.findings[0].kind, kind);
    assert.equal(result.findings[0].proposed.index, 2);
    assert.doesNotMatch(JSON.stringify(result), /Sav|Other/);
  }
  assert.equal(guardSpec(spec, spec.replace('await', 'expect(x).toBeVisible(); await')).weakening, false);
});

test('only newly introduced skips, exclusive tests and mocks weaken a spec', () => {
  for (const modifier of ['skip', 'fixme', 'only']) {
    const result = guardSpec(spec, spec.replace('test(', 'test.' + modifier + '('));
    assert.equal(result.findings[0].kind, 'added-skip');
    assert.equal(result.findings[0].proposed.index, 1);
    assert.equal(result.weakening, true);
  }
  for (const call of ['page.route', 'context.route', 'vi.mock', 'jest.mock']) {
    const source = spec + '\n' + call + "('**/api/**', () => {});";
    const result = guardSpec(spec, source);
    assert.equal(result.findings[0].kind, 'added-mock');
    assert.equal(result.findings[0].proposed.index, 4);
    assert.equal(guardSpec(source, source).weakening, false);
    assert.equal(guardSpec(spec, spec + ' // ' + call + '()').weakening, false);
  }
});

test('retry and timeout limits are compared numerically within their scopes', () => {
  for (const wrapper of ['test.describe.configure', 'test.use', 'defineConfig']) {
    const source = wrapper + '({ retries: 3 });\n' + spec;
    assert.equal(guardSpec(spec, source).findings[0].kind, 'added-retries');
    assert.equal(guardSpec(source.replace('3', '1'), source).weakening, true);
    assert.equal(guardSpec(source, source.replace('3', '1')).weakening, false);
    assert.equal(guardSpec(source, source.replace('3', '0')).weakening, false);
  }
  for (const source of ['export default { timeout: 900 };', 'test.setTimeout(900);']) {
    const raised = guardSpec(source, source.replace('900', '1_000'));
    assert.equal(raised.findings[0].kind, 'raised-timeout');
    assert.equal(raised.findings[0].proposed.index, 1);
    for (const value of ['0', '-1']) {
      const disabled = source.replace('900', value);
      const result = guardSpec(source, disabled);
      assert.equal(result.weakening, true);
      assert.equal(result.findings[0].kind, 'raised-timeout');
      assert.equal(guardSpec(disabled, source).weakening, false);
    }
  }
});

test('property access trivia cannot hide a skip or mock, and conditional skips are not test blocks', () => {
  const source = spec.replace('await', "test /* reason */ .skip(flag, 'reason'); page .route('/api', handler); await");
  const result = guardSpec(spec, source);
  assert.deepEqual(result.findings.map(f => f.kind), ['added-skip', 'added-mock']);
  assert.equal(result.rows.length, 1);
  assert.equal(guardSpec(source, spec).weakening, false);
});

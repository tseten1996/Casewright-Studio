import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../examples/sample.json' with { type: 'json' };
import { guardPlan, guardScenario, guardSpec } from '../src/assertion-guard.js';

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

const format = 'casewright-scenario/v1';
const url = 'https://example.org/orders';
const load = {
  format, kind: 'load', payload: { title: 'Peak', url, users: 50, seconds: 30, maxMs: 500 },
  assertions: [
    { check: 'threshold', path: '/latency/p95', op: '<=', value: 200 },
    { check: 'schema', path: '/body', schema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } },
    { check: 'matches', path: '/message', pattern: '^Saved \\d+$' },
  ],
};

function edited(source, edit) {
  const draft = structuredClone(source);
  edit(draft);
  return draft;
}

function outcome(before, after) {
  const { findings, weakening } = guardScenario(before, after);
  return { kinds: findings.map(f => f.kind + ':' + f.severity), weakening };
}

test('an unchanged scenario has no findings, whatever the assertion or key order', () => {
  const shuffled = edited(load, draft => {
    draft.assertions.reverse();
    draft.assertions[1].schema = { required: ['id'], properties: { id: { type: 'integer' } }, type: 'object' };
  });
  const result = guardScenario(load, shuffled);
  assert.deepEqual(result.findings, []);
  assert.ok(result.rows.every(row => row.kind === 'same'));
  assert.equal(result.weakening, false);
  assert.equal(result.digest, guardScenario(load, structuredClone(shuffled)).digest);
});

test('a relaxed threshold, removed contract check or loosened regex weakens a scenario', () => {
  for (const [edit, kind, summary] of [
    [draft => { draft.assertions[0].value = 500; }, 'changed-assertion', 'threshold /latency/p95'],
    [draft => { draft.assertions[0].op = '>='; }, 'changed-assertion', 'threshold /latency/p95'],
    [draft => { draft.assertions[0].path = '/latency/p50'; }, 'removed-assertion', 'threshold /latency/p95'],
    [draft => { draft.assertions.splice(1, 1); }, 'removed-assertion', 'schema /body'],
    [draft => { draft.assertions[1].schema.required = []; }, 'changed-assertion', 'schema /body'],
    [draft => { draft.assertions[2].pattern = 'Saved'; }, 'changed-assertion', 'matches /message'],
    [draft => { draft.assertions[2].flags = 'i'; }, 'changed-assertion', 'matches /message'],
    [draft => { delete draft.assertions; }, 'removed-assertion', 'threshold /latency/p95'],
  ]) {
    const result = guardScenario(load, edited(load, edit));
    assert.equal(result.weakening, true);
    assert.equal(result.findings[0].kind, kind);
    assert.equal(result.findings[0].severity, 'weakening');
    assert.equal(result.findings[0].baseline.summary, summary);
    assert.doesNotMatch(JSON.stringify(result), /Saved|500/);
  }
});

test('a stricter threshold and an added assertion are notices', () => {
  assert.deepEqual(outcome(load, edited(load, draft => { draft.assertions[0].value = 100; })),
    { kinds: ['changed-assertion:notice'], weakening: false });
  assert.deepEqual(outcome(edited(load, draft => { draft.assertions.pop(); }), load),
    { kinds: ['added-assertion:notice'], weakening: false });
  const range = [200, 10].map((value, i) => ({ check: 'threshold', path: '/p95', op: i ? '>=' : '<=', value }));
  const narrower = [{ ...range[1], value: 20 }, { ...range[0], value: 100 }];
  assert.deepEqual(outcome({ ...load, assertions: range }, { ...load, assertions: narrower }),
    { kinds: ['changed-assertion:notice', 'changed-assertion:notice'], weakening: false });
  // A new strict check cannot stand in for one that was dropped.
  const swapped = edited(load, draft => {
    draft.assertions.push({ check: 'threshold', path: '/latency/p95', op: '<=', value: 300 });
  });
  assert.equal(outcome(swapped, edited(load, draft => { draft.assertions[0].value = 100; })).weakening, true);
});

test('the order of limits on one path does not change the verdict', () => {
  for (const [op, baseline, tighter, looser] of /** @type {[string, number[], number[], number[]][]} */ ([
    ['<=', [200, 100], [50, 150], [150, 180]], ['>=', [10, 20], [30, 15], [12, 15]],
  ])) {
    const limits = values => ({ ...load, assertions: values.map(value => ({ check: 'threshold', path: '/p95', op, value })) });
    for (const before of [baseline, baseline.toReversed()]) {
      for (const after of [tighter, tighter.toReversed()]) {
        const { findings, weakening } = guardScenario(limits(before), limits(after));
        assert.equal(weakening, false);
        const strictest = findings.find(f => before[f.baseline.index] === baseline.at(-1));
        assert.equal(after[strictest.proposed.index], tighter[0]);
      }
      for (const after of [looser, looser.toReversed()])
        assert.equal(guardScenario(limits(before), limits(after)).weakening, true);
    }
  }
});

test('expected results built into each scenario kind are guarded', () => {
  const scenario = (kind, payload) => ({ format, kind, payload: { title: 'Orders', ...payload } });
  const api = scenario('api', { url, method: 'GET', status: 200 });
  const db = scenario('db', { query: 'SELECT id FROM orders', rows: 3 });
  const agent = scenario('agent', { prompt: 'Refund order 7', expected: 'Asks for approval' });
  const evaluation = scenario('eval', { prompt: 'Greet', rubric: 'Polite', minScore: 0.8 });
  const resilience = scenario('resilience', { url, fault: 'latency', expected: 'Shows a retry' });
  for (const { before, change, severity = 'weakening' } of [
    { before: api, change: { status: 500 } },
    { before: db, change: { rows: 0 } },
    { before: agent, change: { expected: 'Replies' } },
    { before: evaluation, change: { rubric: 'Any' } },
    { before: evaluation, change: { minScore: 0.1 } },
    { before: evaluation, change: { minScore: 0.9 }, severity: 'notice' },
    { before: resilience, change: { expected: 'Loads' } },
    { before: load, change: { maxMs: 900 } },
    { before: load, change: { maxMs: 100 }, severity: 'notice' },
    { before: load, change: { users: 1 } },
    { before: load, change: { seconds: 1 } },
    { before: load, change: { users: 90 }, severity: 'notice' },
  ]) {
    const after = { ...before, payload: { ...before.payload, ...change } };
    assert.deepEqual(outcome(before, after),
      { kinds: ['changed-assertion:' + severity], weakening: severity === 'weakening' }, JSON.stringify(change));
  }
  assert.deepEqual(outcome(api, edited(api, draft => { draft.payload.method = 'HEAD'; })),
    { kinds: ['changed-step:notice'], weakening: false });
  assert.equal(guardScenario(api, db).findings[0].kind, 'removed-test');
  assert.equal(guardScenario(api, db).weakening, true);
});

test('browser scenarios keep the plan findings and add their own assertions', () => {
  const browser = { format, kind: 'browser', payload: plan, assertions: load.assertions };
  const after = { ...browser, payload: { ...plan, steps: plan.steps.slice(0, 2) }, assertions: [] };
  // The remaining plan must still end with an assertion.
  after.payload.steps.push({ ...plan.steps[2], value: 'Other' });
  const planOnly = guardPlan(plan, after.payload);
  const result = guardScenario(browser, after);
  assert.equal(planOnly.weakening, true);
  assert.deepEqual(result.findings.slice(0, planOnly.findings.length), planOnly.findings);
  assert.deepEqual(result.rows.slice(0, planOnly.rows.length), planOnly.rows);
  assert.deepEqual(result.findings.slice(planOnly.findings.length).map(f => f.kind), Array(3).fill('removed-assertion'));
  assert.equal(new Set(result.findings.map(f => f.id)).size, result.findings.length);
});

test('scenario digests bind hidden values and invalid scenarios throw a fixed error', () => {
  const digest = value => guardScenario(load, edited(load, draft => { draft.assertions[0].value = value; })).digest;
  assert.notEqual(digest(500), digest(501));
  for (const input of [null, {}, { ...load, kind: 'synthetic-kind' }, { ...load, assertions: {} },
    { ...load, assertions: null }, { ...load, assertions: [{ check: 'equals', path: '', value: NaN }] },
    { ...load, assertions: [{ check: 'equals', path: '/password', value: 'synthetic123' }] },
    { ...load, assertions: [{ check: 'schema', path: '', schema: { const: undefined } }] },
    { ...load, assertions: [{ check: 'equals', path: '', value: { id: undefined } }] },
    { ...load, assertions: [{ check: 'matches', path: '', pattern: '(' }] }]) {
    assert.throws(() => guardScenario(load, input), /^Error: Invalid scenario$/);
    assert.throws(() => guardScenario(input, load), /^Error: Invalid scenario$/);
  }
  const nulls = { ...load, assertions: [{ check: 'equals', path: '', value: { id: null } }] };
  assert.deepEqual(outcome(nulls, structuredClone(nulls)), { kinds: [], weakening: false });
});

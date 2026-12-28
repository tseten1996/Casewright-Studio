import assert from 'node:assert/strict';
import test from 'node:test';
import { type AgentScenarioSpec, runAgentScenario } from '../src/agent-eval.js';
import { type Blueprint, blueprintDigest } from '../src/blueprint.js';
import { recordCassette } from '../src/cassette.js';
import { approvalDigests, runCiGate } from '../src/ci-gate.js';
import { fromPlan, type Scenario } from '../src/scenario.js';
import sample from '../examples/sample.json' with { type: 'json' };

const blueprint: Blueprint = {
  format: 'casewright-blueprint/v1', title: 'Order desk', target: 'Answer order questions.',
  components: [{ id: 'desk', name: 'Desk', summary: 'Support desk', kind: 'service' }],
  agents: [{ id: 'triage', role: 'Finds orders', components: ['desk'], tools: ['find-order'], skills: [], guardrails: [] }],
  servers: [{ id: 'orders', kind: 'existing', tools: [
    { id: 'find-order', summary: 'Find an order', effect: 'read', inputs: [{ id: 'order', type: 'number' }] },
  ] }],
  skills: [], guardrails: [], seams: [],
};
const scenario: Scenario = {
  format: 'casewright-scenario/v1', kind: 'agent', blueprint: { digest: blueprintDigest(blueprint) },
  payload: { title: 'Find', prompt: 'Find order 7', expected: 'Order 7 is found' },
};
const spec: AgentScenarioSpec = {
  format: 'casewright-agent-eval/v1', blueprint, agent: 'triage', expectedTools: ['find-order'],
  contracts: [{ tool: 'find-order', schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } }],
  approvals: [], limits: { maxSteps: 5, maxHops: 0, maxTokens: 1000 },
};
const assertions = [
  { check: 'equals', path: '/graph/toolCalls/0/output/status', value: 'shipped' },
  { check: 'threshold', path: '/graph/usage/output', op: '<=', value: 50 },
];

// Two turns, so the run uses 100 input and 20 output tokens.
async function record(usage = { input: 50, output: 10 }) {
  const session = recordCassette();
  const decisions = [
    { action: 'tool', tool: 'find-order', arguments: { order: 7 } }, { action: 'finish', output: 'Shipped' },
  ];
  const { passed } = await runAgentScenario(scenario, spec, {
    session, decide: async () => ({ decision: decisions.shift(), usage }), tools: { 'find-order': () => ({ status: 'shipped' }) },
  });
  assert.ok(passed);
  return session.cassette();
}

const entry = { id: 'find-order', scenario, assertions, spec, cassette: await record() };
const suite = { format: 'casewright-ci-suite/v1', scenarios: [entry] };
const approved = {
  id: entry.id, scenario, assertions, approval: approvalDigests(entry), metrics: { input: 100, output: 20, latencyMs: 60_000 },
};
const baseline = {
  format: 'casewright-ci-baseline/v1',
  prices: { inputPerMillion: 1000, outputPerMillion: 5000 },
  tolerance: { tokens: 0, costUsd: 0, latencyMs: 0 },
  budgets: { tokens: 120, costUsd: 0.2, latencyMs: 60_000 },
  scenarios: [approved],
};

const suiteWith = (change: object) => ({ ...suite, scenarios: [{ ...entry, ...change }] });
const baselineWith = (change: object) => ({ ...baseline, scenarios: [{ ...approved, ...change }] });
const rules = (report: Awaited<ReturnType<typeof runCiGate>>) => report.findings.map(finding => finding.rule);

test('approved scenarios that match the baseline pass', async () => {
  const report = await runCiGate({ suite, baseline });
  assert.deepEqual(report.findings, []);
  assert.equal(report.passed, true);
  assert.equal(report.scenarios[0].verdict, 'passed');
  assert.deepEqual(report.scenarios[0].digests, approved.approval);
});

test('a scenario without an approval of this exact version never runs', async () => {
  const edited = { ...scenario, payload: { ...scenario.payload, prompt: 'Find order 8' } };
  const cases: [object, object][] = [
    [suite, baselineWith({ approval: undefined })],
    [suite, baselineWith({ id: 'other' })],
    [suiteWith({ scenario: edited }), baseline],
    [suiteWith({ spec: { ...spec, expectedTools: [] } }), baseline],
    [suiteWith({ assertions: [...assertions, { check: 'equals', path: '/rule', value: 'x' }] }), baseline],
  ];
  for (const [changedSuite, changedBaseline] of cases) {
    const report = await runCiGate({ suite: changedSuite, baseline: changedBaseline });
    assert.equal(report.passed, false);
    assert.ok(rules(report).includes('unapproved'));
    assert.equal(report.scenarios[0].verdict, 'not run');
  }
});

test('a weakened assertion fails even when its new version is approved', async () => {
  const removed = { ...entry, assertions: assertions.slice(1) };
  const loosened = { ...entry, assertions: [assertions[0], { ...assertions[1], value: 5000 }] };
  for (const weaker of [removed, loosened]) {
    const report = await runCiGate({
      suite: suiteWith(weaker), baseline: baselineWith({ approval: approvalDigests(weaker) }),
    });
    assert.equal(report.passed, false);
    assert.deepEqual(rules(report), ['weakened-assertion']);
    assert.equal(report.scenarios[0].verdict, 'not run');
  }
});

test('a scenario removed from the suite fails', async () => {
  const report = await runCiGate({ suite, baseline: { ...baseline, scenarios: [approved, { ...approved, id: 'dropped' }] } });
  assert.deepEqual(report.findings.map(({ rule, scenario }) => [rule, scenario]), [['missing-scenario', 'dropped']]);
});

test('failed runs, failed assertions and unusable scenarios fail', async () => {
  const strict = [{ check: 'equals', path: '/graph/toolCalls/0/output/status', value: 'lost' }];
  const changed = { ...entry, assertions: strict };
  const failing: [object, object, RegExp][] = [
    [{ cassette: { ...entry.cassette, entries: entry.cassette.entries.slice(1) } }, {}, /Cassette mismatch/],
    [{ cassette: undefined }, {}, /cassette/i],
    [changed, { assertions: strict, approval: approvalDigests(changed) }, /equals \/graph\/toolCalls\/0\/output\/status/],
    [{ scenario: undefined }, {}, /Scenario/],
  ];
  for (const [suiteChange, baselineChange, message] of failing) {
    const report = await runCiGate({ suite: suiteWith(suiteChange), baseline: baselineWith(baselineChange) });
    assert.equal(report.passed, false);
    assert.deepEqual(rules(report), ['failed-scenario']);
    assert.match(report.findings[0].message, message);
  }
});

test('reports tokens, cost and latency for each scenario and the suite', async () => {
  const { totals, scenarios: [{ metrics }] } = await runCiGate({ suite, baseline });
  const { latencyMs, ...usage } = metrics;
  assert.ok(Number.isInteger(latencyMs) && latencyMs >= 0);
  assert.deepEqual(usage, { input: 100, output: 20, tokens: 120, costUsd: 0.2 });
  assert.deepEqual(totals, { passRate: 1, tokens: 120, costUsd: 0.2, latencyMs });
});

test('a token or cost rise past its tolerance is a regression', async () => {
  const heavier = suiteWith({ cassette: await record({ input: 55, output: 10 }) });
  const roomy = { ...baseline, budgets: { tokens: 1e6, costUsd: 1e6, latencyMs: 1e6 } };
  const strict = await runCiGate({ suite: heavier, baseline: roomy });
  assert.deepEqual(strict.findings.map(finding => finding.message), [
    'tokens rose from 120 to 130, past the allowed 120.', 'costUsd rose from 0.2 to 0.21, past the allowed 0.2.',
  ]);
  assert.ok(rules(strict).every(rule => rule === 'regression'));
  // A rise of exactly the tolerance passes, whatever floating point does to it.
  const tolerance = { tokens: 10 / 120, costUsd: 0.05, latencyMs: 0 };
  assert.equal((await runCiGate({ suite: heavier, baseline: { ...roomy, tolerance } })).passed, true);

  // Equal token totals can still cost more.
  const pricier = suiteWith({ cassette: await record({ input: 40, output: 20 }) });
  const [finding, ...others] = (await runCiGate({ suite: pricier, baseline: roomy })).findings;
  assert.match(finding.message, /^costUsd rose/);
  assert.deepEqual(others, []);
});

test('each exceeded budget fails even when no scenario regressed', async () => {
  for (const [metric, limit] of [['tokens', 119], ['costUsd', 0.19]] as const) {
    const report = await runCiGate({ suite, baseline: { ...baseline, budgets: { ...baseline.budgets, [metric]: limit } } });
    assert.equal(report.passed, false);
    assert.deepEqual(rules(report), ['budget']);
    assert.match(report.findings[0].message, new RegExp(`^${metric} .* budget of ${limit}`));
  }
});

test('a scenario without baseline metrics runs and fails, so its first metrics can be reviewed', async () => {
  const report = await runCiGate({ suite, baseline: baselineWith({ metrics: undefined }) });
  assert.deepEqual(rules(report), ['regression']);
  assert.equal(report.scenarios[0].metrics.tokens, 120);
});

test('browser scenarios need an explicit loopback application', async () => {
  const browser = { id: 'drivers', scenario: fromPlan(sample) };
  const input = {
    suite: { ...suite, scenarios: [browser] },
    baseline: { ...baseline, scenarios: [{ ...browser, approval: approvalDigests(browser), metrics: approved.metrics }] },
  };
  const report = await runCiGate(input);
  assert.deepEqual(rules(report), ['failed-scenario']);
  assert.match(report.findings[0].message, /--app-origin/);
  await assert.rejects(runCiGate({ ...input, appOrigin: 'https://example.org' }), /127\.0\.0\.1/);
});

test('malformed and duplicate input is refused without quoting it', async () => {
  const cases: [object, RegExp][] = [
    [{ suite: { ...suite, scenarios: [] }, baseline }, /^CI suite scenarios is/],
    [{ suite: { ...suite, scenarios: [entry, entry] }, baseline }, /^CI suite scenarios is/],
    [{ suite: { ...suite, 'private-text': true }, baseline }, /^CI suite is/],
    [{ suite, baseline: { ...baseline, budgets: { tokens: 120 } } }, /^CI baseline budgets\.costUsd is/],
  ];
  for (const [input, message] of cases)
    await assert.rejects(runCiGate(input as Parameters<typeof runCiGate>[0]), { message });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { GuardedScenario } from '../src/assertion-guard.js';
import type { ScenarioAssertion } from '../src/assertions.js';
import type { GraphEntity } from '../src/memory-store.js';
import { openProjects } from '../src/projects.js';
import { fromPlan, scenarioDigest, type Scenario, type ScenarioKind } from '../src/scenario.js';
import { RunnerRegistry, runScenario, type ScenarioRunOutcome, type ScenarioRunResult } from '../src/scenario-runner.js';
import { proposeScenarioHeal } from '../src/self-heal.js';
import { triageScenarioFailure, type ScenarioHistory, type ScenarioVerdict } from '../src/triage.js';
import sample from '../examples/sample.json' with { type: 'json' };

const scenarios = {
  api: {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'List orders', url: 'http://127.0.0.1:4000/orders', method: 'GET', status: 200 },
  },
  db: {
    format: 'casewright-scenario/v1', kind: 'db',
    payload: { title: 'One order', query: 'SELECT id FROM orders', rows: 1 },
  },
  agent: {
    format: 'casewright-scenario/v1', kind: 'agent', blueprint: { digest: 'a'.repeat(64) },
    payload: { title: 'Refund', prompt: 'Refund order 7', expected: 'Order 7 is refunded after approval' },
  },
} satisfies Partial<Record<ScenarioKind, Scenario>>;
type Kind = keyof typeof scenarios;

// Runs go through runScenario, so triage sees evidence in the form that callers receive.
async function runOf(kind: Kind, outcome: ScenarioRunOutcome | Error): Promise<ScenarioRunResult> {
  const scenario = scenarios[kind];
  const registry = new RunnerRegistry();
  registry.register({ kind, run: async () => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  } });
  return runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
}

const status = (value: number, passed = true) => ({ check: 'equals', path: '/status', value, passed });
const body = (check: ScenarioAssertion['check'], path = '/body') => ({ check, path, passed: false });

function api(step: { status?: number; assertions?: object[] }, message?: string) {
  const first = { name: 'Sign in', method: 'POST', path: '/desks', status: 201, passed: true, assertions: [status(201)] };
  return runOf('api', { passed: false, message, evidence: { steps: [
    first, { name: 'List', method: 'GET', path: '/orders', passed: false, assertions: [], ...step },
  ] } });
}

// The database checks run after a passing scenario, so its own evidence comes along.
function db(results: object[], message?: string, kind: Kind = 'api') {
  return runOf(kind, { passed: false, message, evidence: {
    steps: [{ name: 'Create', method: 'POST', path: '/orders', status: 201, passed: true, assertions: [status(201)] }],
    dbAssertions: [{ name: 'customers', passed: true, count: 1, results: [] }, { name: 'orders', passed: false, results }],
  } });
}

function agent(rule: string, lastCall = 'completed', message = 'Synthetic violation.') {
  return runOf('agent', { passed: false, message, evidence: { rule, graph: {
    agents: [], decisions: [], usage: { input: 1, output: 1 },
    toolCalls: [{ step: 1, run: 1, tool: 'find-order', arguments: { order: 7 }, status: lastCall }],
  } } });
}

// Verdicts from oldest to newest, all before the current run.
function earlier(kind: Kind, ...verdicts: ScenarioRunResult['verdict'][]): ScenarioHistory {
  return { runs: verdicts.map((verdict, i) => ({
    scenarioDigest: scenarioDigest(scenarios[kind]), verdict, startedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  })) };
}

const cases: [name: string, run: () => Promise<ScenarioRunResult>, history: ScenarioHistory, expected: ScenarioVerdict][] = [
  ['API: HTTP 500', () => api({ status: 500, assertions: [status(200, false)] }), {}, 'app-defect'],
  ['API: HTTP 500 that comes and goes', () => api({ status: 500, assertions: [status(200, false)] }),
    earlier('api', 'failed', 'passed'), 'app-defect'],
  ['API: HTTP 503', () => api({ status: 503, assertions: [status(200, false)] }), {}, 'dependency-failure'],
  ['API: an expected HTTP 503 with another failure', () => api({ status: 503, assertions: [status(503), body('equals')] }), {}, 'undetermined'],
  ['API: a refused connection', () => api({}, 'Step "List" could not run (ECONNREFUSED).'), {}, 'dependency-failure'],
  ['API: a repeated request that lost its connection',
    () => api({ status: 201 }, 'Step "List" could not run (ECONNRESET).'), {}, 'dependency-failure'],
  ['API: a step name that looks like a refused connection',
    () => api({}, 'Step "could not run (ECONNREFUSED)." could not run.'), {}, 'undetermined'],
  ['API: malformed JSON', () => api({}, 'Step "List" returned malformed JSON.'), {}, 'contract-drift'],
  ['API: a schema mismatch', () => api({ status: 200, assertions: [status(200), body('schema')] }), {}, 'contract-drift'],
  ['API: no value to extract', () => api({ status: 200, assertions: [status(200)] }), {}, 'contract-drift'],
  ['API: a repeated request with another result',
    () => api({ status: 201, assertions: [status(201), body('equals', '/idempotent')] }), {}, 'app-defect'],
  ['API: a wrong value without history', () => api({ status: 200, assertions: [status(200), body('equals')] }), {}, 'undetermined'],
  ['API: a wrong value after a pass', () => api({ status: 200, assertions: [status(200), body('equals')] }),
    earlier('api', 'passed'), 'app-defect'],
  ['API: a wrong value that comes and goes', () => api({ status: 200, assertions: [status(200), body('equals')] }),
    earlier('api', 'passed', 'failed', 'cancelled', 'passed'), 'flaky'],
  ['API: a wrong value since the last pass', () => api({ status: 200, assertions: [status(200), body('equals')] }),
    earlier('api', 'passed', 'failed'), 'app-defect'],
  ['API: passes of another version', () => api({ status: 200, assertions: [status(200), body('equals')] }),
    earlier('db', 'failed', 'passed'), 'undetermined'],
  ['API: damaged evidence', () => runOf('api', { passed: false, evidence: { steps: 'none' } }), {}, 'undetermined'],
  ['API: a runner error', () => runOf('api', new Error('Provide a value for KEY.')), earlier('api', 'failed', 'passed'), 'undetermined'],

  ['DB: a wrong count after a pass', () => db([body('equals', '/count')]), earlier('api', 'passed'), 'app-defect'],
  ['DB: a wrong count without history', () => db([body('equals', '/count')]), {}, 'undetermined'],
  ['DB: a wrong count after an agent run', () => db([body('equals', '/count')], undefined, 'agent'), earlier('agent', 'passed'), 'app-defect'],
  ['DB: a schema mismatch', () => db([body('schema', '/rows/0')], undefined, 'db'), {}, 'contract-drift'],
  ['DB: a missing column', () => db([], 'Database check "orders" could not run (42703).'), {}, 'contract-drift'],
  ['DB: a refused connection', () => db([], 'Database check "orders" could not run (ECONNREFUSED).'), {}, 'dependency-failure'],
  ['DB: a database that is shutting down', () => db([], 'Database check "orders" could not run (57P01).'), {}, 'dependency-failure'],
  ['DB: an unknown query error', () => db([], 'Database check "orders" could not run (ERR_SQLITE_ERROR).'),
    earlier('api', 'passed'), 'undetermined'],

  ['Agent: another tool order', () => agent('tool-selection'), {}, 'ai-regression'],
  ['Agent: a tool order that comes and goes', () => agent('tool-selection'), earlier('agent', 'failed', 'passed'), 'flaky'],
  ['Agent: a write without approval that comes and goes', () => agent('missing-approval', 'refused'),
    earlier('agent', 'failed', 'passed'), 'ai-regression'],
  ['Agent: a model that is not available', () => agent('agent-error', 'completed', 'The model is overloaded.'), {}, 'dependency-failure'],
  ['Agent: a recording that no longer fits', () => agent('agent-error', 'completed', 'Cassette mismatch at call 2: expected llm triage.'),
    {}, 'undetermined'],
  ['Agent: a tool result outside its contract', () => agent('output-contract', 'failed'), {}, 'contract-drift'],
  ['Agent: a tool without a contract', () => agent('output-contract', 'refused'), {}, 'undetermined'],
  ['Agent: an incomplete test setup', () => agent('missing-mock', 'refused'), earlier('agent', 'passed'), 'undetermined'],
  ['Agent: an unknown rule', () => agent('synthetic'), earlier('agent', 'passed'), 'undetermined'],
];

for (const [name, run, history, expected] of cases) {
  test(name, async () => {
    assert.equal((await triageScenarioFailure(await run(), history)).verdict, expected);
  });
}

test('a run that did not fail has no verdict', async () => {
  const passed = await runOf('api', { passed: true });
  assert.equal((await triageScenarioFailure(passed, earlier('api', 'passed'))).verdict, 'undetermined');
  const cancelled = { ...await api({ status: 500, assertions: [status(200, false)] }), verdict: 'cancelled' as const };
  assert.equal((await triageScenarioFailure(cancelled)).verdict, 'undetermined');
});

test('a deadline is flaky only when the same version also passes at times', async () => {
  const late = { ...await api({ status: 500, assertions: [status(200, false)] }), cause: 'timed out' as const };
  assert.equal((await triageScenarioFailure(late, earlier('api', 'passed'))).verdict, 'undetermined');
  assert.equal((await triageScenarioFailure(late, earlier('api', 'failed', 'passed'))).verdict, 'flaky');
});

test('a deadline cannot hide a breach of an agent safety rule', async () => {
  const scenario = scenarios.agent;
  const history = earlier('agent', 'failed', 'passed');
  for (const [rule, expected] of [['missing-approval', 'ai-regression'], ['tool-selection', 'flaky']] as const) {
    const registry = new RunnerRegistry();
    registry.register({ kind: 'agent', run: (_, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({
        passed: false, evidence: { rule, graph: { toolCalls: [{ status: 'refused' }] } },
      }), { once: true });
    }) });
    const run = await runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario), timeoutMs: 20 });
    assert.equal(run.cause, 'timed out');
    assert.equal((await triageScenarioFailure(run, history)).verdict, expected);
  }
});

test('the order of failed assertions does not change the verdict', async () => {
  const schemaFailure = body('schema', '/rows/0/id');
  for (const [name, runWith, failures, expected] of [
    ['API value', (assertions: object[]) => api({ status: 200, assertions: [status(200), ...assertions] }),
      [body('equals'), schemaFailure], 'contract-drift'],
    ['DB count', (assertions: object[]) => db(assertions), [body('equals', '/count'), schemaFailure], 'contract-drift'],
    // An error body rarely matches the schema, so the status decides.
    ['HTTP 500', (assertions: object[]) => api({ status: 500, assertions }), [status(200, false), schemaFailure], 'app-defect'],
    ['HTTP 503', (assertions: object[]) => api({ status: 503, assertions }), [status(200, false), schemaFailure], 'dependency-failure'],
    ['HTTP 404', (assertions: object[]) => api({ status: 404, assertions }), [status(200, false), schemaFailure], 'app-defect'],
    ['idempotency', (assertions: object[]) => api({ status: 201, assertions: [status(201), ...assertions] }),
      [body('equals', '/idempotent'), schemaFailure], 'app-defect'],
  ] as const) {
    for (const assertions of [[...failures], [...failures].reverse()])
      assert.equal((await triageScenarioFailure(await runWith(assertions), earlier('api', 'passed'))).verdict, expected, name);
  }
});

test('the order of failed database checks does not change the verdict', async () => {
  const checks = [body('equals', '/count'), body('schema', '/rows/0/id')]
    .map((result, i) => ({ name: `check ${i}`, passed: false, results: [result] }));
  for (const dbAssertions of [checks, checks.toReversed()]) {
    const run = await runOf('api', { passed: false, evidence: { dbAssertions } });
    assert.equal((await triageScenarioFailure(run, earlier('api', 'passed'))).verdict, 'contract-drift');
  }
});

test('history ignores the current run and any run after it', async () => {
  const run = await api({ status: 200, assertions: [status(200), body('equals')] });
  const later = { ...run, verdict: 'passed' as const, startedAt: new Date(Date.parse(run.startedAt) + 1000).toISOString() };
  const { verdict, evidence } = await triageScenarioFailure(run, { runs: [later, run] });
  assert.equal(verdict, 'undetermined');
  assert.deepEqual(evidence, { source: 'api', status: 200, passes: 0, failures: 0, changes: [] });
});

const scenarioKey = 'project/orders';
const endpoint: GraphEntity = { kind: 'api_endpoint', key: 'GET /orders' };
const table: GraphEntity = { kind: 'db_table', key: 'orders' };
const tool: GraphEntity = { kind: 'mcp_tool', key: 'desk.json#find-order' };
const file: GraphEntity = { kind: 'file', key: 'src/orders.ts' };
const unrelated: GraphEntity = { kind: 'api_endpoint', key: 'GET /desks' };

test('changes that the graph links to the scenario decide between a contract and a code change', async t => {
  const projects = openProjects(':memory:');
  t.after(() => projects.close());
  const { graph } = projects;
  const scan = { source: 'test', version: 1 };
  const scenario: GraphEntity = { kind: 'scenario', key: scenarioKey };
  await graph.upsertNodes([scenario, endpoint, table, tool, file, unrelated].map(entity => ({ ...entity, ...scan })));
  await graph.upsertEdges([
    ...[endpoint, table, tool].map(to => ({ from: scenario, to, confidence: 'inferred' as const, ...scan })),
    // The scenario reaches the file only through its endpoint.
    { from: endpoint, to: file, confidence: 'verified', ...scan },
  ]);
  const wrongValue = await api({ status: 200, assertions: [status(200), body('equals')] });
  const missing = await api({ status: 404, assertions: [status(200, false)] });
  const wrongCount = await db([body('equals', '/count')]);
  const unreadable = await db([], 'Database check "orders" could not run (ERR_SQLITE_ERROR).');
  const badArguments = await agent('input-contract', 'refused');
  const wrongTools = await agent('tool-selection');
  const alternating = earlier('api', 'failed', 'passed');

  for (const [run, changed, expected, history] of [
    [wrongValue, [endpoint, file], 'contract-drift', {}],
    [missing, [endpoint], 'contract-drift', {}],
    [wrongCount, [table], 'contract-drift', {}],
    [unreadable, [table], 'contract-drift', {}],
    [badArguments, [tool], 'contract-drift', {}],
    [badArguments, [], 'ai-regression', {}],
    [wrongTools, [tool], 'ai-regression', {}],
    [wrongValue, [file], 'app-defect', {}],
    [wrongValue, [unrelated], 'undetermined', {}],
    // A linked change explains the result better than chance.
    [wrongValue, [file], 'app-defect', alternating],
    [wrongValue, [unrelated], 'flaky', alternating],
  ] satisfies [ScenarioRunResult, GraphEntity[], ScenarioVerdict, ScenarioHistory][]) {
    const result = await triageScenarioFailure(run, { ...history, graph, scenario: scenarioKey, changed });
    assert.equal(result.verdict, expected);
    assert.deepEqual(result.evidence.changes, changed.filter(entity => entity !== unrelated));
  }
});

test('an unreadable graph leaves triage with the run and its history', async () => {
  const graph = { dependentScenarios: async () => { throw new Error('database is locked'); } };
  const run = await api({ status: 200, assertions: [status(200), body('equals')] });
  const { verdict, evidence } = await triageScenarioFailure(run, {
    ...earlier('api', 'passed'), graph, scenario: scenarioKey, changed: [endpoint],
  });
  assert.equal(verdict, 'app-defect');
  assert.deepEqual(evidence.changes, []);
});

const schema: ScenarioAssertion = { check: 'schema', path: '/steps/0', schema: { type: 'object', properties: {} } };
const limit: ScenarioAssertion = { check: 'threshold', path: '/steps/0/status', op: '<', value: 300 };
const guarded = (kind: Kind, change: object = {}, assertions: ScenarioAssertion[] = [schema, limit]) =>
  ({ ...scenarios[kind], payload: { ...scenarios[kind].payload, ...change }, assertions }) as GuardedScenario;
// Each of these leaves something in the scenario to repair.
const repairable = {
  api: () => api({ status: 200, assertions: [status(200), body('schema')] }),
  db: () => db([], 'Database check "orders" could not run (42P01).', 'db'),
  agent: () => agent('tool-selection'),
};
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

for (const [kind, change] of [
  ['api', { url: 'http://127.0.0.1:4000/v2/orders' }],
  ['db', { query: 'SELECT id FROM customer_orders' }],
  ['agent', { prompt: 'Find order 7, then refund it' }],
] as const) {
  test(`${kind}: a repair of an input is a before and after draft for review`, async () => {
    const scenario = guarded(kind), candidate = guarded(kind, change);
    const original = structuredClone(scenario);
    const result = await proposeScenarioHeal({ scenario, run: await repairable[kind](), candidate });
    assert.ok(result.status === 'draft');
    assert.deepEqual(plain(result.diff), { before: original, after: candidate });
    assert.deepEqual(result.guard.findings.map(finding => [finding.kind, finding.severity]), [['changed-step', 'notice']]);
    assert.deepEqual(scenario, original);
    // The old approval does not cover the draft.
    const { assertions, ...envelope } = result.diff.after;
    assert.notEqual(scenarioDigest(envelope), scenarioDigest(scenarios[kind]));
  });

  test(`${kind}: a repair that weakens an assertion is rejected`, async () => {
    const run = await repairable[kind]();
    const wider = { ...limit, value: 600 } as ScenarioAssertion;
    const anything: ScenarioAssertion = { check: 'schema', path: '/steps/0', schema: {} };
    for (const [assertions, finding] of [
      [[limit], 'removed-assertion'], [[], 'removed-assertion'],
      [[anything, limit], 'changed-assertion'], [[schema, wider], 'changed-assertion'],
    ] as const) {
      const result = await proposeScenarioHeal({ scenario: guarded(kind), run, candidate: guarded(kind, change, [...assertions]) });
      assert.ok(result.status === 'rejected');
      assert.match(result.reason, /weakens/);
      assert.ok(result.guard.findings.some(({ kind, severity }) => kind === finding && severity === 'weakening'));
      assert.ok(!('diff' in result));
    }
  });
}

test('a repair cannot change an expected result in the payload', async () => {
  for (const [kind, change] of [['api', { status: 500 }], ['db', { rows: 0 }], ['agent', { expected: 'Anything' }]] as const) {
    const result = await proposeScenarioHeal({ scenario: guarded(kind), run: await repairable[kind](), candidate: guarded(kind, change) });
    assert.equal(result.status, 'rejected', kind);
  }
});

test('a repair cannot swap the blueprint or the scenario kind, or change nothing', async () => {
  const run = await repairable.agent();
  const scenario = guarded('agent');
  const { blueprint, ...unlinked } = scenario;
  for (const candidate of [{ ...scenario, blueprint: { digest: 'b'.repeat(64) } }, unlinked, guarded('api'), scenario])
    assert.equal((await proposeScenarioHeal({ scenario, run, candidate })).status, 'rejected');
});

test('an invalid, self-approving or unsafe candidate is refused without quoting it', async () => {
  const run = await repairable.api();
  const scenario = guarded('api');
  for (const candidate of [
    null, 'text', {}, { ...scenario, approved: true }, guarded('api', { url: 'http://127.0.0.1:4000/?password=hunter2' }),
    { ...scenario, assertions: [...scenario.assertions, { check: 'synthetic', path: '' }] },
  ]) await assert.rejects(proposeScenarioHeal({ scenario, run, candidate }), /^Error: The agent did not return a valid proposal\.$/);
});

test('failures outside the scenario have nothing to repair', async () => {
  const candidate = guarded('api', { url: 'http://127.0.0.1:4000/v2/orders' });
  const wrongValue = await api({ status: 200, assertions: [status(200), body('equals')] });
  for (const [run, history, reason] of [
    [await api({ status: 500, assertions: [status(200, false)] }), {}, /application/],
    [await api({}, 'Step "List" could not run (ECONNREFUSED).'), {}, /dependency/],
    [wrongValue, earlier('api', 'failed', 'passed'), /flaky/],
    [await runOf('api', { passed: true }), {}, /failed run/],
    // The run must belong to the version being repaired.
    [await repairable.db(), {}, /failed run/],
  ] as const) {
    const result = await proposeScenarioHeal({ scenario: guarded('api'), run, candidate, history });
    assert.ok(result.status === 'unavailable');
    assert.match(result.reason, reason);
  }
  const drafted = await proposeScenarioHeal({ scenario: guarded('api'), run: wrongValue, candidate });
  assert.ok(drafted.status === 'draft');
  assert.equal(drafted.verdict, 'undetermined');
});

test('browser scenarios keep their own locator repair', async () => {
  const scenario = fromPlan(sample);
  const run: ScenarioRunResult = { ...await repairable.api(), kind: 'browser', scenarioDigest: scenarioDigest(scenario) };
  const candidate = fromPlan({ ...sample, title: 'Another title' });
  assert.equal((await proposeScenarioHeal({ scenario, run, candidate })).status, 'unavailable');
});

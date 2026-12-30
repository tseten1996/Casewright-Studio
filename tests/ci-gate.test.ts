import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type AgentScenarioSpec, runAgentScenario } from '../src/agent-eval.js';
import { type Blueprint, blueprintDigest } from '../src/blueprint.js';
import { recordCassette } from '../src/cassette.js';
import { approvalDigests, ciGateMarkdown, runCiGate } from '../src/ci-gate.js';
import { fromPlan, type Scenario } from '../src/scenario.js';
import { makeServer } from '../src/server.js';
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

test('an approved browser scenario runs on the configured application', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const appOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const browser = { id: 'drivers', scenario: fromPlan({ ...sample, url: appOrigin + '/demo' }) };
  const report = await runCiGate({
    suite: { ...suite, scenarios: [browser] }, appOrigin,
    baseline: { ...baseline, scenarios: [{ ...browser, approval: approvalDigests(browser), metrics: { input: 0, output: 0, latencyMs: 60_000 } }] },
  });
  assert.deepEqual(report.findings, []);
  assert.equal(report.totals.tokens, 0);
  assert.ok(report.totals.latencyMs > 0);
});

test('a relative demo plan is refused before it can contact any origin', async t => {
  const requests = { app: 0, other: 0 };
  const listen = async (name: keyof typeof requests, body: () => string) => {
    const server = createServer((_, response) => {
      requests[name]++;
      response.setHeader('content-type', 'text/html').end(body());
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  };
  const other = await listen('other', () => '');
  const appOrigin = await listen('app', () => `<h1>Ready</h1><img src="${other}/pixel">`);
  const browser = { id: 'demo', scenario: fromPlan({
    title: 'Demo', url: '/demo', steps: [{ action: 'visible', locator: { by: 'role', role: 'heading', name: 'Ready' } }],
  }) };
  const report = await runCiGate({
    suite: { ...suite, scenarios: [browser] }, appOrigin,
    baseline: { ...baseline, scenarios: [{ ...browser, approval: approvalDigests(browser), metrics: approved.metrics }] },
  });
  assert.deepEqual(requests, { app: 0, other: 0 });
  assert.deepEqual(rules(report), ['failed-scenario']);
  assert.match(report.findings[0].message, /absolute URL/);
});

test('changing the input during a run cannot change what is checked', async () => {
  const strict = { ...entry, assertions: [{ check: 'equals', path: '/graph/toolCalls/0/output/status', value: 'lost' }] };
  const input = structuredClone({
    suite: suiteWith(strict), baseline: baselineWith({ assertions: strict.assertions, approval: approvalDigests(strict) }),
  });
  const run = runCiGate(input);
  input.suite.scenarios[0].assertions.length = 0;
  input.baseline.budgets.tokens = 0;
  assert.deepEqual((await run).findings.map(({ message }) => message), ['Assertion failed: equals /graph/toolCalls/0/output/status']);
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

test('the Markdown summary shows untrusted text as plain text', () => {
  const markdown = ciGateMarkdown({
    schema: 'casewright.ci-gate/v1', passed: false, budgets: baseline.budgets,
    totals: { passRate: 0, tokens: 0, costUsd: 0, latencyMs: 0 }, scenarios: [{ id: 'find-order', verdict: 'failed' }],
    findings: [{ rule: 'failed-scenario', scenario: 'find-order', message: 'x\n# <img src=a> @team [link](https://example.org) | `' }],
  });
  assert.match(markdown, /^## Casewright CI gate: failed/);
  assert.doesNotMatch(markdown, /<img|@team|\[link|https:\/\/|\n# /);
});

// Records any attempt to open a connection, then refuses it. The clock step makes every run take over a second.
const preload = `
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
const refuse = () => { writeFileSync(process.env.NETWORK_LOG, 'used'); throw new Error('Network blocked'); };
net.Socket.prototype.connect = refuse;
net.Server.prototype.listen = refuse;
dns.lookup = refuse;
dgram.createSocket = refuse;
globalThis.fetch = refuse;
if (process.env.SLOW_CLOCK) {
  let ticks = 0;
  performance.now = () => (ticks += 1000);
}
`;

async function cli(t: TestContext, input: { suite?: unknown; baseline?: unknown }, { args = [], env = {} }: { args?: string[]; env?: object } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ci-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  await writeFile(path('preload.mjs'), preload);
  for (const [name, value] of Object.entries(input))
    await writeFile(path(name + '.json'), typeof value === 'string' ? value : JSON.stringify(value));
  const child = spawn(process.execPath, [
    '--import', pathToFileURL(path('preload.mjs')).href, fileURLToPath(new URL('../src/ci-gate.js', import.meta.url)),
    ...Object.keys(input).flatMap(name => ['--' + name, path(name + '.json')]), ...args.map(arg => arg.replace('ROOT', root)),
  ], { env: { ...process.env, NETWORK_LOG: path('network'), ...env } });
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  const usedNetwork = await access(path('network')).then(() => true, () => false);
  return { code, stdout, stderr, usedNetwork, root };
}

test('the command prints JSON and Markdown, and exits 0 without using the network', async t => {
  const { code, stdout, stderr, usedNetwork, root } = await cli(t, { suite, baseline }, { args: ['--proof-dir', 'ROOT/evidence'] });
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.passed, true);
  assert.match(stderr, /^## Casewright CI gate: passed\n/);
  assert.match(stderr, /\| find-order \| passed \| 120 \| 0\.2 \|/);
  assert.equal(usedNetwork, false);
  assert.deepEqual(await readdir(join(root, 'evidence', 'proof')), [report.scenarios[0].proofId]);
});

test('the command exits 1 for every failure mode without using the network', async t => {
  const weaker = { ...entry, assertions: [] };
  const lower = (budgets: object) => ({ ...baseline, budgets: { ...baseline.budgets, ...budgets } });
  const cases: [string, object, object, object?][] = [
    ['unapproved', suite, baselineWith({ approval: undefined })],
    ['weakened-assertion', suiteWith(weaker), baselineWith({ approval: approvalDigests(weaker) })],
    ['missing-scenario', suite, { ...baseline, scenarios: [approved, { ...approved, id: 'dropped' }] }],
    ['failed-scenario', suiteWith({ cassette: { ...entry.cassette, entries: [] } }), baseline],
    ['regression', suite, baselineWith({ metrics: { input: 90, output: 20, latencyMs: 60_000 } })],
    ['budget', suite, lower({ tokens: 119 })],
    ['budget', suite, lower({ costUsd: 0.19 })],
    ['budget', suite, lower({ latencyMs: 500 }), { SLOW_CLOCK: '1' }],
  ];
  await Promise.all(cases.map(async ([rule, changedSuite, changedBaseline, env]) => {
    const { code, stdout, stderr, usedNetwork } = await cli(t, { suite: changedSuite, baseline: changedBaseline }, { env });
    assert.equal(code, 1, rule);
    const report = JSON.parse(stdout);
    assert.equal(report.passed, false);
    assert.deepEqual([...new Set(rules(report))], [rule]);
    assert.match(stderr, /^## Casewright CI gate: failed\n/);
    assert.equal(usedNetwork, false);
  }));
});

test('the command exits 1 for unusable input without quoting it', async t => {
  const cases: [Parameters<typeof cli>[1], string[], RegExp][] = [
    [{ suite }, [], /^Usage: /],
    [{ suite, baseline }, ['--private-text'], /^Usage: /],
    [{ suite: '{ private-text', baseline }, [], /^Could not read the suite as JSON\.$/m],
    [{ suite: {}, baseline }, [], /^CI suite format is missing/],
    [{ suite, baseline }, ['--app-origin', 'https://private-text.example'], /application origin/],
  ];
  for (const [input, args, message] of cases) {
    const { code, stdout, stderr } = await cli(t, input, { args });
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, message);
    assert.ok(!stderr.includes('private-text'));
  }
});

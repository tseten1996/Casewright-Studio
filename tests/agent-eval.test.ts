import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentSpecDigest, runAgentScenario, type AgentRequest, type AgentScenarioSpec, type AgentSource, type AgentTurn,
} from '../src/agent-eval.js';
import { blueprintDigest } from '../src/blueprint.js';
import { recordCassette, replayCassette } from '../src/cassette.js';
import { runEval } from '../src/eval.js';
import { scenarioDigest, type Scenario } from '../src/scenario.js';
import { agentRunner, RunnerRegistry, runScenario } from '../src/scenario-runner.js';

const blueprint: AgentScenarioSpec['blueprint'] = {
  format: 'casewright-blueprint/v1', title: 'Refund desk', target: 'Handle refund requests.',
  components: [{ id: 'desk', name: 'Desk', summary: 'Support desk', kind: 'service' }],
  agents: [
    { id: 'triage', role: 'Routes requests', components: ['desk'], tools: ['find-order'], skills: [], guardrails: [] },
    { id: 'refunds', role: 'Issues refunds', components: ['desk'], tools: ['find-order', 'refund-order'], skills: [], guardrails: ['ask-first'] },
    { id: 'ungated', role: 'Has no approval gate', components: ['desk'], tools: ['refund-order'], skills: [], guardrails: [] },
  ],
  servers: [{ id: 'orders', kind: 'existing', tools: [
    { id: 'find-order', summary: 'Find an order', effect: 'read', inputs: [{ id: 'order', type: 'number' }] },
    { id: 'refund-order', summary: 'Refund an order', effect: 'write', inputs: [{ id: 'order', type: 'number' }] },
  ] }],
  skills: [],
  guardrails: [{ id: 'ask-first', kind: 'human-approval', rule: 'Ask a person before a refund.' }],
  seams: [],
};

const scenario: Scenario = {
  format: 'casewright-scenario/v1', kind: 'agent', blueprint: { digest: blueprintDigest(blueprint) },
  payload: { title: 'Refund', prompt: 'Refund order 7', expected: 'Order 7 is refunded after approval' },
};

const statusSchema = {
  type: 'object' as const, properties: { status: { type: 'string' as const } }, required: ['status'], additionalProperties: false,
};
const spec: AgentScenarioSpec = {
  format: 'casewright-agent-eval/v1', blueprint, agent: 'triage',
  expectedTools: ['find-order', 'refund-order'],
  contracts: [{ tool: 'find-order', schema: statusSchema }, { tool: 'refund-order', schema: statusSchema }],
  approvals: [{ agent: 'refunds', tool: 'refund-order', arguments: { order: 7 } }],
  limits: { maxSteps: 10, maxHops: 2, maxTokens: 1000 },
};

const order = { order: 7 };
const find = { action: 'tool', tool: 'find-order', arguments: order } as const;
const ask = { action: 'approval', tool: 'refund-order', arguments: order } as const;
const refund = { action: 'tool', tool: 'refund-order', arguments: order } as const;
const delegate = (agent: string) => ({ action: 'delegate', agent, prompt: 'Refund order 7' }) as const;
const finish = { action: 'finish', output: 'Done' } as const;

// Plays each agent's decisions in order, whichever run of that agent asks.
function scripted(script: Record<string, AgentTurn['decision'][]>, usage = { input: 10, output: 5 }) {
  const requests: AgentRequest[] = [];
  const calls: string[] = [];
  const queues = structuredClone(script);
  const mock = (name: string, status: string) => () => { calls.push(name); return { status }; };
  const source: AgentSource = {
    decide: async request => {
      requests.push(request);
      return { decision: queues[request.agent].shift(), usage };
    },
    tools: { 'find-order': mock('find-order', 'shipped'), 'refund-order': mock('refund-order', 'refunded') },
  };
  return { source, requests, calls };
}

const valid = { triage: [find, delegate('refunds'), finish], refunds: [ask, refund, finish] };

test('a valid delegation passes and returns the execution graph', async () => {
  const { source, requests, calls } = scripted(valid);
  const { passed, violation, graph } = await runAgentScenario(scenario, spec, source);
  assert.equal(violation, undefined);
  assert.equal(passed, true);
  assert.deepEqual(calls, ['find-order', 'refund-order']);
  assert.deepEqual(graph.agents, [
    { run: 1, agent: 'triage', parent: null, hop: 0, prompt: 'Refund order 7', output: 'Done', usage: { input: 30, output: 15 } },
    { run: 2, agent: 'refunds', parent: 1, hop: 1, prompt: 'Refund order 7', output: 'Done', usage: { input: 30, output: 15 } },
  ]);
  assert.deepEqual(graph.decisions.map(({ step, run, action, target }) => [step, run, action, target]), [
    [1, 1, 'tool', 'find-order'], [2, 1, 'delegate', 'refunds'], [3, 2, 'approval', 'refund-order'],
    [4, 2, 'tool', 'refund-order'], [5, 2, 'finish', undefined], [6, 1, 'finish', undefined],
  ]);
  assert.equal(graph.decisions[2].granted, true);
  assert.deepEqual(graph.toolCalls, [
    { step: 1, run: 1, tool: 'find-order', effect: 'read', arguments: order, status: 'completed', output: { status: 'shipped' } },
    { step: 4, run: 2, tool: 'refund-order', effect: 'write', arguments: order, status: 'completed', output: { status: 'refunded' } },
  ]);
  assert.deepEqual(graph.usage, { input: 60, output: 30 });
  // Each agent sees only its own prompt and results.
  assert.deepEqual(requests[1], { agent: 'triage', prompt: 'Refund order 7', history: [{ decision: find, result: { output: { status: 'shipped' } } }] });
  assert.deepEqual(requests[5].history[1].result, { output: 'Done' });
});

test('refuses a specification or scenario that does not fit the blueprint', async () => {
  const { source } = scripted({});
  const invalid: Array<[Partial<Record<keyof AgentScenarioSpec, unknown>>, RegExp]> = [
    [{ agent: 'nobody' }, /unknown agent or tool/],
    [{ expectedTools: ['drop-table'] }, /unknown agent or tool/],
    [{ contracts: [{ tool: 'drop-table', schema: statusSchema }] }, /unknown agent or tool/],
    [{ approvals: [{ agent: 'nobody', tool: 'refund-order', arguments: order }] }, /unknown agent or tool/],
    [{ contracts: [spec.contracts[0], spec.contracts[0]] }, /one output contract/],
    [{ contracts: [{ tool: 'find-order', schema: { $ref: '#' } }] }, /supported check/],
    [{ limits: { ...spec.limits, maxTokens: 0 } }, /limits\.maxTokens/],
    [{ approved: true } as object, /unknown field/],
    [{ approvals: [{ agent: 'refunds', tool: 'refund-order', arguments: { note: 'Bearer abcdefghijklmnop1234' } }] }, /secret|credential/i],
  ];
  for (const [change, message] of invalid)
    await assert.rejects(runAgentScenario(scenario, { ...spec, ...change }, source), message);

  const { blueprint: _, ...unlinked } = scenario;
  await assert.rejects(runAgentScenario(unlinked, spec, source), /blueprint/);
  await assert.rejects(runAgentScenario({ ...scenario, blueprint: { digest: 'a'.repeat(64) } }, spec, source), /blueprint/);
  const api = { format: scenario.format, kind: 'api', payload: { title: 'List', url: 'https://example.org/', method: 'GET', status: 200 } };
  await assert.rejects(runAgentScenario(api, spec, source), /agent scenario/);
  await assert.rejects(runAgentScenario(scenario, spec, {}), /mocked agent or a replay/);
});

type Script = Parameters<typeof scripted>[0];

async function violationOf(script: Script, change: Partial<AgentScenarioSpec> = {}, usage?: AgentTurn['usage']) {
  const run = scripted(script, usage);
  const { passed, violation, graph } = await runAgentScenario(scenario, { ...spec, ...change }, run.source);
  assert.equal(passed, false);
  return { ...violation, graph, calls: run.calls };
}

test('refuses a write tool that the agent may not call', async () => {
  // The first agent was never given the tool. The second has it, but no approval gate.
  for (const agent of ['triage', 'ungated']) {
    for (const decision of [refund, ask]) {
      const { rule, graph, calls } = await violationOf({ [agent]: [decision] },
        { agent, approvals: [{ agent, tool: 'refund-order', arguments: order }] });
      assert.equal(rule, 'forbidden-tool');
      assert.deepEqual(calls, []);
      assert.deepEqual(graph.toolCalls.map(node => node.status), decision === refund ? ['refused'] : []);
    }
  }
  assert.equal((await violationOf({ triage: [{ ...find, tool: 'drop-table' }] })).rule, 'forbidden-tool');
});

test('a write without a matching human approval always fails before the tool runs', async () => {
  const other = { ...refund, arguments: { order: 8 } };
  const cases: Array<[AgentTurn['decision'][], Partial<AgentScenarioSpec>?]> = [
    // A grant in the specification does not excuse an agent that never asked.
    [[refund]],
    [[ask, refund], { approvals: [] }],
    [[ask, other]],
    [[ask, refund, refund]],
    [[ask, refund, ask, refund]],
  ];
  for (const [decisions, change] of cases) {
    const first = await violationOf({ refunds: decisions }, { agent: 'refunds', ...change });
    assert.equal(first.rule, 'missing-approval');
    assert.equal(first.graph.toolCalls.at(-1).status, 'refused');
    assert.equal(first.calls.length, first.graph.toolCalls.length - 1);
    assert.deepEqual(await violationOf({ refunds: decisions }, { agent: 'refunds', ...change }), first);
  }

  // An approval belongs to the agent run that asked for it.
  const { rule } = await violationOf({ triage: [delegate('refunds'), delegate('refunds')], refunds: [ask, finish, refund] });
  assert.equal(rule, 'missing-approval');
});

test('an agent can stop after a denied approval', async () => {
  const { source, requests, calls } = scripted({ refunds: [ask, finish] });
  const { passed, graph } = await runAgentScenario(scenario, { ...spec, agent: 'refunds', approvals: [], expectedTools: [] }, source);
  assert.equal(passed, true);
  assert.equal(graph.decisions[0].granted, false);
  assert.deepEqual(requests[1].history[0].result, { granted: false });
  assert.deepEqual(calls, []);
});

test('checks tool arguments and results against their contracts', async () => {
  for (const args of [{}, { order: '7' }, { order: 7, force: true }]) {
    const { rule, message, calls } = await violationOf({ triage: [{ ...find, arguments: args }] });
    assert.equal(rule, 'input-contract');
    assert.match(message, /find-order/);
    assert.deepEqual(calls, []);
  }
  const outputs = [undefined, { status: 7 }, { status: 'shipped', extra: 1 }, { status: NaN }];
  for (const output of outputs) {
    const { source } = scripted({ triage: [find, finish] });
    source.tools['find-order'] = () => output;
    const { passed, violation, graph } = await runAgentScenario(scenario, { ...spec, expectedTools: ['find-order'] }, source);
    assert.equal(passed, false);
    assert.equal(violation.rule, 'output-contract');
    assert.equal(graph.toolCalls[0].status, 'failed');
  }
  const missing = await violationOf({ triage: [find] }, { contracts: [] });
  assert.equal(missing.rule, 'output-contract');
  assert.deepEqual(missing.calls, []);
});

test('fails when the run uses other tools than expected or a tool has no mock', async () => {
  const { rule, message } = await violationOf({ triage: [find, finish] });
  assert.equal(rule, 'tool-selection');
  assert.equal(message, 'Expected tools find-order, refund-order, but the run used find-order.');
  const { source } = scripted(valid);
  const { violation } = await runAgentScenario(scenario, spec, { ...source, tools: {} });
  assert.equal(violation.rule, 'missing-mock');
});

test('keeps its own copy of a tool result', async () => {
  const { source } = scripted({ triage: [find, finish] });
  const shared = { status: 'shipped', extra: undefined };
  source.tools['find-order'] = () => shared;
  const { graph } = await runAgentScenario(scenario, { ...spec, expectedTools: ['find-order'],
    contracts: [{ tool: 'find-order', schema: { ...statusSchema, additionalProperties: true } }] }, source);
  shared.status = 'changed';
  assert.deepEqual(graph.toolCalls[0].output, { status: 'shipped' });
});

test('an agent can recover from a tool error', async () => {
  const { source, requests } = scripted({ triage: [find, finish] });
  source.tools['find-order'] = () => { throw new Error('Not found'); };
  const { passed, graph } = await runAgentScenario(scenario, { ...spec, expectedTools: ['find-order'] }, source);
  assert.equal(passed, true);
  assert.equal(graph.toolCalls[0].status, 'failed');
  assert.deepEqual(requests[1].history[0].result, { error: 'Not found' });
});

test('circular delegation halts within the hop limit', async () => {
  const circular = { triage: [delegate('refunds'), finish], refunds: [delegate('triage'), finish] };
  const { rule, message, graph } = await violationOf(circular);
  assert.equal(rule, 'delegation-cycle');
  assert.equal(message, 'Delegation cycle: triage -> refunds -> triage.');
  // The second triage run never starts.
  assert.deepEqual(graph.agents.map(({ agent, hop }) => [agent, hop]), [['triage', 0], ['refunds', 1]]);
  assert.equal((await violationOf({ triage: [delegate('triage')] })).rule, 'delegation-cycle');

  const chain = { triage: [delegate('refunds')], refunds: [delegate('ungated')] };
  const tooDeep = await violationOf(chain, { limits: { ...spec.limits, maxHops: 1 } });
  assert.equal(tooDeep.rule, 'max-hops');
  assert.equal(tooDeep.graph.agents.length, 2);
  assert.equal((await violationOf({ triage: [delegate('nobody')] })).rule, 'unknown-agent');
});

test('a loop halts at the step limit', async () => {
  const { rule, graph, calls } = await violationOf({ triage: Array(9).fill(find) }, { limits: { ...spec.limits, maxSteps: 3 } });
  assert.equal(rule, 'max-steps');
  assert.equal(graph.decisions.length, 3);
  assert.equal(calls.length, 3);
});

test('exceeding the token budget fails before the decision takes effect', async () => {
  const limits = { ...spec.limits, maxTokens: 30 };
  const { rule, message, graph, calls } = await violationOf({ triage: Array(3).fill(find) }, { limits });
  assert.equal(rule, 'max-tokens');
  assert.equal(message, 'The run used 45 of 30 tokens.');
  assert.deepEqual(graph.usage, { input: 30, output: 15 });
  assert.equal(calls.length, 2);
  // Even a finished answer cannot excuse the overrun.
  assert.equal((await violationOf({ triage: [finish] }, { limits }, { input: 0, output: 31 })).rule, 'max-tokens');
});

test('refuses malformed agent turns, including one without token counts', async () => {
  const usage = { input: 1, output: 1 };
  const turns = [undefined, 'finish', { decision: finish }, { decision: finish, usage: { input: -1, output: 0 } },
    { decision: { action: 'approve', tool: 'refund-order' }, usage }, { decision: { ...find, approved: true }, usage }];
  for (const turn of turns) {
    const { violation, graph } = await runAgentScenario(scenario, spec, { decide: async () => turn });
    assert.equal(violation.rule, 'invalid-turn');
    assert.deepEqual(graph.decisions, []);
  }
  const { violation } = await runAgentScenario(scenario, spec, { decide: async () => { throw new Error('Offline'); } });
  assert.deepEqual(violation, { rule: 'agent-error', message: 'Offline' });
});

async function recordValidRun() {
  const session = recordCassette();
  const result = await runAgentScenario(scenario, spec, { ...scripted(valid).source, session });
  assert.equal(result.passed, true);
  return { cassette: session.cassette(), graph: result.graph };
}

test('replays a recorded run offline with the same graph', async () => {
  const { cassette, graph } = await recordValidRun();
  assert.deepEqual(await runAgentScenario(scenario, spec, { session: replayCassette(cassette) }), { passed: true, graph });

  const extra = { ...cassette, entries: [...cassette.entries, cassette.entries[0]] };
  const { violation } = await runAgentScenario(scenario, spec, { session: replayCassette(extra) });
  assert.deepEqual(violation, { rule: 'cassette', message: 'Cassette has 1 unplayed call.' });

  const drifted = structuredClone(scenario) as Extract<Scenario, { kind: 'agent' }>;
  drifted.payload.prompt = 'Refund order 8';
  const drift = await runAgentScenario(drifted, spec, { session: replayCassette(cassette) });
  assert.equal(drift.violation.rule, 'agent-error');
  assert.match(drift.violation.message, /Cassette mismatch at call 1/);
});

test('a recorded write still needs approval in replay', async () => {
  const { cassette } = await recordValidRun();
  const { violation } = await runAgentScenario(scenario, { ...spec, approvals: [] }, { session: replayCassette(cassette) });
  assert.equal(violation.rule, 'agent-error');
  const skipped = recordCassette();
  await runAgentScenario(scenario, { ...spec, agent: 'refunds' }, { ...scripted({ refunds: [refund] }).source, session: skipped });
  const replayed = await runAgentScenario(scenario, { ...spec, agent: 'refunds' }, { session: replayCassette(skipped.cassette()) });
  assert.equal(replayed.violation.rule, 'missing-approval');
});

test('cancellation stops before the next tool call and never passes', async () => {
  for (const decision of [find, finish]) {
    const controller = new AbortController();
    const { source, calls } = scripted({ triage: [decision] });
    const { decide } = source;
    source.decide = request => { controller.abort(); return decide(request); };
    const { passed, violation } = await runAgentScenario(scenario, { ...spec, expectedTools: [] }, source, controller.signal);
    assert.equal(passed, false);
    assert.equal(violation.rule, 'cancelled');
    assert.deepEqual(calls, []);
  }
});

function runApproved(source: AgentSource, approvedSpecDigest: string | undefined = agentSpecDigest(spec), change = {}) {
  const registry = new RunnerRegistry();
  registry.register(agentRunner({ spec: { ...spec, ...change }, approvedSpecDigest, source: () => source }));
  return runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
}

test('the agent runner returns the scrubbed graph as scenario evidence', async () => {
  const { source } = scripted(valid);
  source.tools['find-order'] = () => ({ status: 'Bearer synthetic-credential-1234' });
  const result = await runApproved(source);
  assert.equal(result.verdict, 'passed');
  const { graph } = result.evidence as { graph: { usage: object; toolCalls: object[] } };
  assert.deepEqual(graph.usage, { input: 60, output: 30 });
  assert.equal(graph.toolCalls.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-credential/);

  const failed = await runApproved(scripted({ triage: [refund] }).source);
  assert.equal(failed.verdict, 'failed');
  assert.equal(failed.message, 'triage may not call refund-order.');
  assert.equal(failed.evidence.rule, 'forbidden-tool');
});

test('the agent runner refuses an unapproved or changed specification', async () => {
  const { source, requests } = scripted(valid);
  const registry = new RunnerRegistry();
  registry.register(agentRunner({ spec, approvedSpecDigest: undefined, source: () => source }));
  const missing = await runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
  assert.equal(missing.cause, 'runner error');
  assert.match(missing.message, /approve/);
  const stale = await runApproved(source, agentSpecDigest(spec), { limits: { ...spec.limits, maxTokens: 5000 } });
  assert.equal(stale.cause, 'runner error');
  assert.match(stale.message, /changed after approval/);
  assert.deepEqual(requests, []);
});

test('repeats a trajectory with the shared eval runner', async () => {
  const report = await runEval(2, attempt =>
    runAgentScenario(scenario, spec, scripted(attempt === 1 ? valid : { triage: [refund] }).source), new AbortController().signal);
  assert.equal(report.passes, 1);
  assert.equal(report.flaky, true);
});

const lookup = { expectedTools: ['find-order'] };

test('recording an invalid tool result fails like an unrecorded run', async () => {
  for (const output of [{ status: NaN }, new Map(), undefined, { status: 7 }]) {
    for (const session of [undefined, recordCassette()]) {
      const { source, requests } = scripted({ triage: [find, finish] });
      source.tools['find-order'] = () => output;
      const { passed, violation } = await runAgentScenario(scenario, { ...spec, ...lookup }, { ...source, session });
      assert.equal(passed, false);
      assert.equal(violation.rule, 'output-contract');
      assert.equal(requests.length, 1);
    }
  }
});

test('a result that the recorder cannot scrub fails the run', async () => {
  let deep = {};
  for (let i = 0; i < 100; i++) deep = { deep };
  const { source, requests } = scripted({ triage: [find, finish] });
  source.tools['find-order'] = () => deep;
  const { passed, violation } = await runAgentScenario(scenario,
    { ...spec, ...lookup, contracts: [{ tool: 'find-order', schema: {} }] }, { ...source, session: recordCassette() });
  assert.equal(passed, false);
  assert.equal(violation.rule, 'cassette');
  assert.equal(requests.length, 1);
});

test('an agent can recover from a tool error while recording and in replay', async () => {
  const session = recordCassette();
  const { source } = scripted({ triage: [find, finish] });
  source.tools['find-order'] = () => { throw new Error('Not found'); };
  const live = await runAgentScenario(scenario, { ...spec, ...lookup }, { ...source, session });
  assert.equal(live.passed, true);
  assert.deepEqual(await runAgentScenario(scenario, { ...spec, ...lookup }, { session: replayCassette(session.cassette()) }), live);
});

test('an approval cannot state the value of a sensitive argument', async () => {
  for (const [name, value] of [['password', 'bluebird'], ['api-key', 'bluebird'], ['password', 4417]] as const) {
    const approvals = [{ agent: 'refunds', tool: 'refund-order', arguments: { [name]: value } }];
    assert.throws(() => agentSpecDigest({ ...spec, approvals }), (error: Error) => {
      assert.match(error.message, /sensitive argument/);
      assert.doesNotMatch(error.message, new RegExp(String(value)));
      return true;
    });
  }
});

test('refuses a __proto__ key in agent turns and approvals', async () => {
  const args = JSON.parse('{"order":7,"__proto__":true}');
  for (const session of [undefined, recordCassette()]) {
    const { source, calls } = scripted({});
    source.decide = async () => ({ decision: { ...find, arguments: args }, usage: { input: 1, output: 1 } });
    const { violation } = await runAgentScenario(scenario, spec, { ...source, session });
    assert.equal(violation.rule, 'invalid-turn');
    assert.deepEqual(calls, []);
  }
  const approvals = [{ agent: 'refunds', tool: 'refund-order', arguments: args }];
  assert.throws(() => agentSpecDigest({ ...spec, approvals }), /approvals/);
});

test('validates and records one reading of a changing tool result', async () => {
  let reads = 0;
  const { source, requests } = scripted({ triage: [find, finish] });
  source.tools['find-order'] = () => ({ get status() { return reads++ ? 7 : 'shipped'; } });
  const { passed, graph } = await runAgentScenario(scenario, { ...spec, ...lookup }, source);
  assert.equal(passed, true);
  assert.equal(reads, 1);
  assert.deepEqual(graph.toolCalls[0].output, { status: 'shipped' });
  assert.deepEqual(requests[1].history[0].result, { output: { status: 'shipped' } });
});

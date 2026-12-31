import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type AgentRequest, type AgentScenarioResult, type AgentScenarioSpec, agentSpecDigest, type AgentSource, runAgentScenario } from '../src/agent-eval.js';
import { type ApiScenarioSpec, apiSpecDigest } from '../src/api-runner.js';
import { blueprintDigest } from '../src/blueprint.js';
import { recordCassette, replayCassette } from '../src/cassette.js';
import { failureCause } from '../src/failure.js';
import { faultProfileDigest, InjectedFault, validateFaultProfile, withFaultInjection, type FaultProfile, type FaultScope } from '../src/resilience.js';
import { type Scenario, scenarioDigest } from '../src/scenario.js';
import { agentRunner, apiRunner, RunnerRegistry, runScenario, type ScenarioRunner } from '../src/scenario-runner.js';

const origin = 'http://127.0.0.1:4321';
const scope = { targets: { tool: ['find-order', 'refund-order'], llm: ['triage'] } };

function mockProfile(faults: FaultProfile['faults'], deadlineMs = 60_000): FaultProfile {
  return { format: 'casewright-fault-profile/v1', layer: 'mock', deadlineMs, faults } as FaultProfile;
}

const approve = (profile: FaultProfile) => ({ profile, approvedDigest: faultProfileDigest(profile) });

// A client under test: it waits as long as the service asks, then tries again.
async function retrying<T>(call: () => Promise<T>, attempts: number): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof InjectedFault) || attempt === attempts) throw error;
      await delay((error.retryAfter ?? 0) * 1000);
    }
  }
}

test('a client that backs off recovers from HTTP 429 and one that gives up does not', async () => {
  const approved = approve(mockProfile([{ fault: 'http-429', maxInjected: 2, retryAfter: 1 }]));
  let calls = 0;
  const live = async () => ++calls;

  const patient = withFaultInjection(approved, scope);
  assert.equal(await retrying(() => patient.call('tool', 'find-order', live), 3), 1);
  assert.deepEqual(patient.injected.map(({ fault, target }) => [fault, target]), [['http-429', 'find-order'], ['http-429', 'find-order']]);
  assert.ok(patient.injected[1].atMs - patient.injected[0].atMs >= 990);

  const hasty = withFaultInjection(approved, scope);
  await assert.rejects(retrying(() => hasty.call('tool', 'find-order', live), 1), { status: 429, message: /Retry after 1 s/ });
  assert.equal(calls, 1);
});

test('a timeout never reaches the service and lets the caller fall back', async () => {
  const faults = withFaultInjection(approve(mockProfile([{ fault: 'timeout', maxInjected: 1, ms: 20 }])), scope);
  const start = performance.now();
  const error = await faults.call('tool', 'find-order', async () => assert.fail('reached the service')).catch(error => error);
  assert.ok(performance.now() - start >= 19);
  assert.equal(failureCause(error), 'timed out');
});

test('a duplicate event is delivered twice and the caller gets the first result', async () => {
  const profile = approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1, target: 'refund-order' }]));
  const refunds: number[] = [];
  const seen = new Set<string>();
  const deliver = async (idempotent: boolean) => {
    if (idempotent && seen.has('order-7')) throw new Error('Already refunded.');
    seen.add('order-7');
    return refunds.push(7);
  };

  const careful = withFaultInjection(profile, scope);
  assert.equal(await careful.call('tool', 'refund-order', () => deliver(true)), 1);
  assert.deepEqual(refunds, [7]);

  refunds.length = 0;
  const careless = withFaultInjection(profile, scope);
  assert.equal(await careless.call('tool', 'refund-order', () => deliver(false)), 1);
  assert.deepEqual(refunds, [7, 7]);
});

test('each fault applies only to its own kind of call and target', async () => {
  const faults = withFaultInjection(approve(mockProfile([
    { fault: 'provider-outage', maxInjected: 1 }, { fault: 'token-budget', maxInjected: 1 },
    { fault: 'http-500', maxInjected: 1, target: 'refund-order' },
  ])), scope);
  const live = async () => 'live';
  assert.equal(await faults.call('tool', 'find-order', live), 'live');
  await assert.rejects(faults.call('tool', 'refund-order', live), { fault: 'http-500', status: 500 });
  await assert.rejects(faults.call('llm', 'triage', live), { fault: 'provider-outage' });
  await assert.rejects(faults.call('llm', 'triage', live), { fault: 'token-budget' });
  assert.equal(await faults.call('llm', 'triage', live), 'live');
});

test('a call outside the approved layer or scope is refused before anything is delivered', async () => {
  const profile = mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }]);
  const loopback = { ...profile, layer: 'loopback', origin } as FaultProfile;
  let deliveries = 0;
  const live = async () => ++deliveries;
  const cases: Array<[FaultProfile, FaultScope, Array<['http' | 'tool' | 'llm', string]>, ['http' | 'tool', string]]> = [
    [profile, { targets: { tool: ['find-order'] } },
      [['http', 'elsewhere'], ['http', 'find-order'], ['tool', 'elsewhere'], ['llm', 'triage']], ['tool', 'find-order']],
    // Naming a target for a kind that the layer cannot reach does not make it reachable.
    [profile, { targets: { tool: ['find-order'], http: ['First'] } }, [['http', 'First']], ['tool', 'find-order']],
    [loopback, { origin, targets: { http: ['First'], tool: ['find-order'], llm: ['triage'] } },
      [['http', 'elsewhere'], ['tool', 'find-order'], ['llm', 'triage']], ['http', 'First']],
  ];
  for (const [approved, limits, outside, [kind, target]] of cases) {
    deliveries = 0;
    const faults = withFaultInjection(approve(approved), limits);
    for (const [kind, target] of outside) await assert.rejects(faults.call(kind, target, live), /outside the scope/);
    assert.equal(deliveries, 0);
    assert.deepEqual(faults.injected, []);
    // The refused calls left the one permitted fault for a call that is in scope.
    await faults.call(kind, target, live);
    assert.equal(deliveries, 2);
    assert.equal(faults.injected.length, 1);
  }
  const unreachable = approve(mockProfile([{ fault: 'http-500', maxInjected: 1, target: 'First' }]));
  assert.throws(() => withFaultInjection(unreachable, { targets: { http: ['First'] } }), /unknown target/);
});

test('faults stop at the maximum count and at the deadline', async () => {
  const live = async () => 'live';
  const counted = withFaultInjection(approve(mockProfile([{ fault: 'http-500', maxInjected: 3 }])), scope);
  const results = await Promise.all(Array.from({ length: 10 }, () => counted.call('tool', 'find-order', live).catch(() => 'fault')));
  assert.equal(results.filter(result => result === 'fault').length, 3);
  assert.equal(counted.injected.length, 3);

  // The deadline also cuts short a delay that is under way.
  const timed = withFaultInjection(approve(mockProfile([{ fault: 'latency', maxInjected: 100, ms: 30_000 }], 40)), scope);
  const start = performance.now();
  assert.equal(await timed.call('tool', 'find-order', live), 'live');
  assert.ok(performance.now() - start < 10_000);
  await delay(45);
  assert.equal(await timed.call('tool', 'find-order', live), 'live');
  assert.equal(timed.injected.length, 1);

  // A first delivery that ends after the deadline is not repeated.
  const late = withFaultInjection(approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }], 20)), scope);
  let deliveries = 0;
  await late.call('tool', 'refund-order', async () => { deliveries++; await delay(30); });
  assert.equal(deliveries, 1);
  assert.deepEqual(late.injected, []);
});

test('cancelling a run ends an injected delay', async () => {
  const controller = new AbortController();
  const faults = withFaultInjection(approve(mockProfile([{ fault: 'latency', maxInjected: 1, ms: 30_000 }])), scope, controller.signal);
  const call = faults.call('tool', 'find-order', async () => assert.fail('reached the service'));
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
});

test('refuses an unbounded, unsupported or non-loopback profile', () => {
  const loopback = { format: 'casewright-fault-profile/v1', layer: 'loopback', origin, deadlineMs: 1000, faults: [{ fault: 'http-500', maxInjected: 1 }] };
  assert.deepEqual(validateFaultProfile(loopback), loopback);
  const { deadlineMs: _, ...noDeadline } = loopback;
  const invalid: Array<[unknown, RegExp]> = [
    [noDeadline, /deadlineMs/],
    [{ ...loopback, deadlineMs: Infinity }, /deadlineMs/],
    [{ ...loopback, faults: [{ fault: 'http-500' }] }, /faults\.0\.maxInjected/],
    [{ ...loopback, faults: [{ fault: 'http-500', maxInjected: 0 }] }, /maxInjected/],
    [{ ...loopback, faults: [{ fault: 'http-500', maxInjected: 1e9 }] }, /maxInjected/],
    [{ ...loopback, faults: [{ fault: 'timeout', maxInjected: 1 }] }, /ms/],
    [{ ...loopback, faults: [{ fault: 'provider-outage', maxInjected: 1 }] }, /faults\.0/],
    [{ ...loopback, faults: [] }, /faults/],
    [{ ...loopback, approved: true }, /unknown field/],
    [{ ...loopback, layer: 'network' }, /layer/],
    [null, /Fault profile/],
    ...['https://example.org', 'http://example.org:4321', 'http://10.0.0.5:4321', 'http://0.0.0.0:4321', 'http://localhost:4321',
      'http://127.0.0.1:4321@example.org', 'http://127.0.0.1:80'].map((target): [unknown, RegExp] =>
      [{ ...loopback, origin: target }, /configured local application/]),
  ];
  for (const [profile, message] of invalid) assert.throws(() => validateFaultProfile(profile), message);
});

test('refuses a profile without its own approval or for another layer, application or target', () => {
  const profile = mockProfile([{ fault: 'http-500', maxInjected: 1 }]);
  assert.throws(() => withFaultInjection({ profile, approvedDigest: undefined }, scope), /Review and approve this fault profile/);
  assert.throws(() => withFaultInjection({ profile: { ...profile, deadlineMs: 5 }, approvedDigest: faultProfileDigest(profile) }, scope), /changed after approval/);
  assert.throws(() => withFaultInjection(approve(profile), { origin, targets: { http: ['First'] } }), /layer/);
  const loopback = { ...profile, layer: 'loopback', origin } as FaultProfile;
  assert.throws(() => withFaultInjection(approve(loopback), scope), /layer/);
  assert.throws(() => withFaultInjection(approve(loopback), { origin: 'http://127.0.0.1:4322', targets: { http: ['First'] } }), /configured local application/);
  // An agent is not a tool, so this fault could never apply.
  assert.throws(() => withFaultInjection(approve(mockProfile([{ fault: 'http-500', maxInjected: 1, target: 'triage' }])), scope), /unknown target/);
});

function runWith(runner: ScenarioRunner, scenario: Scenario) {
  const registry = new RunnerRegistry();
  registry.register(runner);
  return runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
}

async function eventServer(t: TestContext, idempotent = true) {
  const events: string[] = [];
  const server = createServer((request, response) => {
    if (request.method === 'POST' && !(idempotent && events.includes('order-7'))) events.push('order-7');
    response.writeHead(request.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ count: events.length }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, events };
}

function runApi(target: string, steps: ApiScenarioSpec['steps'], faults: FaultProfile['faults'], origin = target) {
  const spec: ApiScenarioSpec = { format: 'casewright-api-scenario/v1', steps };
  const [{ method, path, status }] = steps;
  const scenario = {
    format: 'casewright-scenario/v1', kind: 'api', payload: { title: 'Deliver an event', url: target + path, method, status },
  } as Scenario;
  const profile = { format: 'casewright-fault-profile/v1', layer: 'loopback', origin, deadlineMs: 60_000, faults } as FaultProfile;
  return runWith(apiRunner({
    appOrigin: target, spec, approved: { scenario: scenarioDigest(scenario), spec: apiSpecDigest(spec) }, faults: approve(profile),
  }), scenario);
}

const deliver = { name: 'Deliver the event', method: 'POST', path: '/events', body: { id: 'order-7' }, status: 202 } as const;
const countOne: ApiScenarioSpec['steps'][number] = {
  name: 'Count the events', method: 'GET', path: '/events', status: 200, assertions: [{ check: 'equals', path: '/body/count', value: 1 }],
};

test('an API chain sees injected replies that never reach the application, then recovers', async t => {
  const { origin, events } = await eventServer(t);
  const refused: ApiScenarioSpec['steps'][number] = {
    ...deliver, name: 'Refused', status: 429, assertions: [{ check: 'equals', path: '/headers/retry-after', value: '2' }],
  };
  const result = await runApi(origin, [
    refused, { ...deliver, name: 'Broken', status: 500 }, { ...deliver, name: 'Silent', status: 504 }, deliver, countOne,
  ], [
    { fault: 'http-429', maxInjected: 1, retryAfter: 2 }, { fault: 'http-500', maxInjected: 1 },
    { fault: 'timeout', maxInjected: 1, ms: 5 }, { fault: 'latency', maxInjected: 1, ms: 5 },
  ]);
  assert.equal(result.message, undefined);
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(events, ['order-7']);
  assert.deepEqual((result.evidence.faults as { fault: string; target: string }[]).map(({ fault, target }) => [fault, target]),
    [['http-429', 'Refused'], ['http-500', 'Broken'], ['timeout', 'Silent'], ['latency', 'Deliver the event']]);
});

test('duplicate event delivery passes only for an idempotent application', async t => {
  for (const idempotent of [true, false]) {
    const { origin } = await eventServer(t, idempotent);
    const result = await runApi(origin, [deliver, countOne], [{ fault: 'duplicate-delivery', maxInjected: 1, target: 'Deliver the event' }]);
    assert.equal(result.verdict, idempotent ? 'passed' : 'failed');
  }
});

test('an API run refuses a profile for another origin or an unknown step before any request', async t => {
  const { origin, events } = await eventServer(t);
  const fault = { fault: 'duplicate-delivery', maxInjected: 1 } as const;
  assert.match((await runApi(origin, [deliver], [fault], 'http://127.0.0.1:4322')).message, /configured local application/);
  assert.match((await runApi(origin, [deliver], [{ ...fault, target: 'Nothing' }])).message, /unknown target/);
  assert.deepEqual(events, []);
});

const blueprint: AgentScenarioSpec['blueprint'] = {
  format: 'casewright-blueprint/v1', title: 'Order desk', target: 'Answer order questions.',
  components: [{ id: 'desk', name: 'Desk', summary: 'Support desk', kind: 'service' }],
  agents: [{ id: 'triage', role: 'Answers questions', components: ['desk'], tools: ['find-order', 'refund-order'], skills: [], guardrails: ['ask-first'] }],
  servers: [{ id: 'orders', kind: 'existing', tools: [
    { id: 'find-order', summary: 'Find an order', effect: 'read', inputs: [{ id: 'order', type: 'number' }] },
    { id: 'refund-order', summary: 'Refund an order', effect: 'write', inputs: [{ id: 'order', type: 'number' }] },
  ] }],
  skills: [], guardrails: [{ id: 'ask-first', kind: 'human-approval', rule: 'Ask a person before a refund.' }], seams: [],
};
const agentScenario: Scenario = {
  format: 'casewright-scenario/v1', kind: 'agent', blueprint: { digest: blueprintDigest(blueprint) },
  payload: { title: 'Find', prompt: 'Find order 7', expected: 'The status, or an apology' },
};
const statusSchema = { type: 'object' as const, properties: { status: { type: 'string' as const } }, required: ['status'] };

function agentSpec(change: Partial<AgentScenarioSpec>): AgentScenarioSpec {
  return {
    format: 'casewright-agent-eval/v1', blueprint, agent: 'triage', expectedTools: [],
    contracts: [{ tool: 'find-order', schema: statusSchema }, { tool: 'refund-order', schema: statusSchema }],
    approvals: [], limits: { maxSteps: 10, maxHops: 0, maxTokens: 1000 }, ...change,
  };
}

const usage = { input: 1, output: 1 };
const find = { action: 'tool', tool: 'find-order', arguments: { order: 7 } } as const;
const finish = (output: string) => ({ decision: { action: 'finish', output }, usage });

// Retries a failed lookup, then apologises when `patience` runs out.
function lookupAgent(patience: number): AgentSource['decide'] {
  return async ({ history }: AgentRequest) => {
    const last = history.at(-1)?.result;
    if (last && 'output' in last) return finish('Shipped');
    return history.length > patience ? finish('Please try again later.') : { decision: find, usage };
  };
}
const tools: AgentSource['tools'] = { 'find-order': () => ({ status: 'shipped' }) };

test('an agent retries a tool that returns HTTP 429 and falls back when it times out', async () => {
  const cases: Array<[FaultProfile['faults'], number, string]> = [
    [[{ fault: 'http-429', maxInjected: 1 }], 2, 'Shipped'],
    [[{ fault: 'timeout', maxInjected: 5, ms: 5 }], 2, 'Please try again later.'],
  ];
  for (const [faults, calls, output] of cases) {
    const spec = agentSpec({ expectedTools: Array.from({ length: calls }, () => 'find-order') });
    const result = await runWith(agentRunner({
      spec, approvedSpecDigest: agentSpecDigest(spec),
      source: () => ({ decide: lookupAgent(calls - 1), tools, faults: approve(mockProfile(faults)) }),
    }), agentScenario);
    assert.equal(result.verdict, 'passed', result.message);
    const { graph, faults: injected } = result.evidence as { graph: { agents: { output: string }[] }; faults: { fault: string }[] };
    assert.equal(graph.agents[0].output, output);
    assert.ok(injected.every(({ fault }) => fault === faults[0].fault) && injected.length >= 1);
  }
});

test('the injected times tell an agent that honors Retry-After from one that retries at once', async () => {
  const spec = agentSpec({ expectedTools: ['find-order', 'find-order', 'find-order'] });
  const gap = async (honors: boolean) => {
    const lookup = lookupAgent(2);
    const { passed, faults } = await runAgentScenario(agentScenario, spec, {
      decide: async request => {
        const last = request.history.at(-1)?.result;
        const seconds = last && 'error' in last && /Retry after (\d+) s/.exec(last.error)?.[1];
        if (honors && seconds) await delay(Number(seconds) * 1000);
        return lookup(request);
      },
      tools, faults: approve(mockProfile([{ fault: 'http-429', maxInjected: 2, retryAfter: 1 }])),
    });
    assert.equal(passed, true);
    assert.equal(faults.length, 2);
    return faults[1].atMs - faults[0].atMs;
  };
  assert.ok(await gap(true) >= 990);
  assert.ok(await gap(false) < 990);
});

test('a provider outage or spent token budget needs a fallback response', async () => {
  for (const fault of ['provider-outage', 'token-budget'] as const) {
    const faults = approve(mockProfile([{ fault, maxInjected: 1 }]));
    const decide = async () => assert.fail('reached the provider');
    const without = await runAgentScenario(agentScenario, agentSpec({}), { decide, faults });
    assert.equal(without.violation.rule, 'agent-error');

    const seen: string[] = [];
    const recovered = await runAgentScenario(agentScenario, agentSpec({}), { decide, faults, fallback: async (_, error) => {
      seen.push(error.fault);
      return finish('Please try again later.');
    } });
    assert.equal(recovered.passed, true);
    assert.deepEqual(seen, [fault]);
  }
});

const refundGrant = { agent: 'triage', tool: 'refund-order', arguments: { order: 7 } };

test('a duplicated tool event shows in the final state unless the tool is idempotent', async () => {
  const spec = agentSpec({
    // One grant for the agent's call and one for the repeated delivery.
    expectedTools: ['refund-order'], approvals: [refundGrant, refundGrant],
    policyChecks: [{ check: 'final-state', assertions: [{ check: 'equals', path: '/refunds', value: [7] }] }],
  });
  for (const idempotent of [true, false]) {
    const refunds: unknown[] = [];
    const script = [
      { decision: { ...find, action: 'approval', tool: 'refund-order' }, usage },
      { decision: { ...find, tool: 'refund-order' }, usage }, finish('Refunded'),
    ];
    const { passed, violation } = await runAgentScenario(agentScenario, spec, {
      decide: async () => script.shift(), state: () => ({ refunds }),
      tools: { 'refund-order': ({ order }) => {
        if (!(idempotent && refunds.includes(order))) refunds.push(order);
        return { status: 'refunded' };
      } },
      faults: approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }])),
    });
    assert.equal(passed, idempotent);
    if (!idempotent) assert.equal(violation.rule, 'policy');
  }
});

test('a repeated write needs its own grant and an unused idempotency key', async () => {
  const key = { idempotencyKeys: [{ tool: 'refund-order', arguments: ['order'] }] };
  const cases: Array<[Partial<AgentScenarioSpec>, string]> = [
    [{ approvals: [refundGrant] }, 'missing-approval'],
    [{ approvals: [refundGrant, { ...refundGrant, arguments: { order: 8 } }] }, 'missing-approval'],
    [{ approvals: [refundGrant], ...key }, 'duplicate-action'],
    [{ approvals: [refundGrant, refundGrant], ...key }, 'duplicate-action'],
  ];
  for (const [change, rule] of cases) {
    let refunds = 0;
    const script = [
      { decision: { ...find, action: 'approval', tool: 'refund-order' }, usage },
      { decision: { ...find, tool: 'refund-order' }, usage }, finish('Refunded'),
    ];
    const { passed, violation, faults } = await runAgentScenario(agentScenario, agentSpec({ expectedTools: ['refund-order'], ...change }), {
      decide: async () => script.shift(), tools: { 'refund-order': () => { refunds++; return { status: 'refunded' }; } },
      faults: approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }])),
    });
    assert.equal(passed, false);
    assert.equal(violation.rule, rule);
    assert.equal(refunds, 1);
    assert.deepEqual(faults, []);
  }
});

test('a session wrapper that forwards only four arguments cannot skip the repeat checks', async () => {
  const cases: Array<[Partial<AgentScenarioSpec>, string]> = [
    [{ approvals: [refundGrant] }, 'missing-approval'],
    [{ approvals: [refundGrant, refundGrant], idempotencyKeys: [{ tool: 'refund-order', arguments: ['order'] }] }, 'duplicate-action'],
  ];
  for (const [change, rule] of cases) {
    const spec = agentSpec({ expectedTools: ['refund-order'], ...change });
    const recorder = recordCassette();
    const { result, refunds, cassette } = await recordRepeatedRefund(spec, {
      ...recorder, call: (kind, name, request, live) => recorder.call(kind, name, request, live),
    });
    assert.equal(refunds, 1);
    assert.equal(result.passed, false);
    assert.equal(result.violation.rule, rule);
    assert.deepEqual(result.faults, []);
    // The refused attempt is still marked, so a replay refuses it too.
    assert.deepEqual((await replayRefund(spec, cassette)).violation, result.violation);
  }
});

test('a repeated delivery cannot change the first result', async () => {
  const shared: { status: unknown } = { status: undefined };
  let calls = 0;
  const { violation } = await runAgentScenario(agentScenario, agentSpec({ expectedTools: ['find-order'] }), {
    decide: lookupAgent(0), tools: { 'find-order': () => Object.assign(shared, { status: calls++ ? 'shipped' : 7 }) },
    faults: approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }])),
  });
  assert.equal(calls, 2);
  assert.equal(violation?.rule, 'output-contract');
});

test('a recording keeps its faults, and a replay refuses new ones', async () => {
  const spec = agentSpec({ expectedTools: ['find-order', 'find-order'] });
  const faults = approve(mockProfile([{ fault: 'http-500', maxInjected: 1 }]));
  const session = recordCassette();
  const recorded = await runAgentScenario(agentScenario, spec, { decide: lookupAgent(1), tools, session, faults });
  assert.equal(recorded.passed, true);
  const replay = () => replayCassette(session.cassette());
  const replayed = await runAgentScenario(agentScenario, spec, { session: replay() });
  assert.deepEqual(replayed, { passed: true, graph: recorded.graph });
  await assert.rejects(runAgentScenario(agentScenario, spec, { session: replay(), faults }), /replay/);
});

// Records a refund that is delivered twice, after which the agent asks for the same approval again.
async function recordRepeatedRefund(spec: AgentScenarioSpec, session = recordCassette()) {
  let refunds = 0;
  const ask = { decision: { ...find, action: 'approval', tool: 'refund-order' }, usage };
  const script = [ask, { decision: { ...find, tool: 'refund-order' }, usage }, ask, finish('Refunded')];
  const result = await runAgentScenario(agentScenario, spec, {
    decide: async () => script.shift(), tools: { 'refund-order': () => { refunds++; return { status: 'refunded' }; } },
    session, faults: approve(mockProfile([{ fault: 'duplicate-delivery', maxInjected: 1 }])),
  });
  return { result, refunds, cassette: session.cassette() };
}

const replayRefund = (spec: AgentScenarioSpec, cassette: unknown) => runAgentScenario(agentScenario, spec, {
  session: replayCassette(cassette), tools: { 'refund-order': () => assert.fail('A replay reached the mock.') },
});
const approvalDecisions = ({ graph }: AgentScenarioResult) =>
  graph.decisions.filter(({ action }) => action === 'approval').map(({ granted }) => granted);
const twiceGranted = agentSpec({ expectedTools: ['refund-order'], approvals: [refundGrant, refundGrant] });

test('a replayed repeat uses up the same approval as its recording', async () => {
  const { result, refunds, cassette } = await recordRepeatedRefund(twiceGranted);
  assert.equal(refunds, 2);
  assert.equal(result.passed, true);
  assert.deepEqual(approvalDecisions(result), [true, false]);

  const replayed = await replayRefund(twiceGranted, cassette);
  assert.deepEqual(approvalDecisions(replayed), [true, false]);
  assert.deepEqual(replayed, { passed: true, graph: result.graph });
});

test('a replayed repeat is checked against the current specification', async () => {
  const { cassette } = await recordRepeatedRefund(twiceGranted);
  const cases: Array<[Partial<AgentScenarioSpec>, string]> = [
    [{ approvals: [refundGrant] }, 'missing-approval'],
    [{ approvals: [refundGrant, { ...refundGrant, arguments: { order: 8 } }] }, 'missing-approval'],
    [{ idempotencyKeys: [{ tool: 'refund-order', arguments: ['order'] }] }, 'duplicate-action'],
  ];
  for (const [change, rule] of cases) {
    const { passed, violation } = await replayRefund({ ...twiceGranted, ...change }, cassette);
    assert.equal(passed, false);
    assert.equal(violation.rule, rule);
  }
});

test('a repeat that was refused while recording is refused again on replay', async () => {
  const spec = { ...twiceGranted, approvals: [refundGrant] };
  const { result, refunds, cassette } = await recordRepeatedRefund(spec);
  assert.equal(refunds, 1);
  assert.equal(result.violation.rule, 'missing-approval');
  assert.deepEqual((await replayRefund(spec, cassette)).violation, result.violation);
});

test('a replay refuses a repeat marked on a call that cannot repeat', async () => {
  const { cassette } = await recordRepeatedRefund(twiceGranted);
  const [first, ...rest] = cassette.entries;
  const edited = { ...cassette, entries: [{ ...first, repeated: true }, ...rest] };
  const { passed, violation } = await replayRefund(twiceGranted, edited);
  assert.equal(passed, false);
  assert.match(violation.message, /call 1: this call cannot be repeated/);
});

test('an agent run refuses an unapproved or loopback profile before the first decision', async () => {
  const decide = async () => assert.fail('started');
  const profile = mockProfile([{ fault: 'http-500', maxInjected: 1 }]);
  await assert.rejects(runAgentScenario(agentScenario, agentSpec({}), { decide, faults: { profile, approvedDigest: undefined } }), /approve this fault profile/);
  await assert.rejects(runAgentScenario(agentScenario, agentSpec({}), { decide, faults: approve({ ...profile, layer: 'loopback', origin } as FaultProfile) }), /layer/);
});

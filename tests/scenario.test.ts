import assert from 'node:assert/strict';
import test from 'node:test';
import { blueprintDigest } from '../src/blueprint.js';
import { fromPlan, scenarioDigest, toPlan, validateScenario } from '../src/scenario.js';
import blueprint from '../examples/blueprint.json' with { type: 'json' };
import plan from '../examples/sample.json' with { type: 'json' };

const format = 'casewright-scenario/v1';
const url = 'https://example.org/orders';
const stubs = [
  { format, kind: 'api', payload: { title: 'List orders', url, method: 'GET', status: 200 } },
  { format, kind: 'db', payload: { title: 'Open orders', query: 'SELECT id\nFROM orders', rows: 3 } },
  { format, kind: 'agent', payload: { title: 'Refund', prompt: 'Refund order 7', expected: 'Asks for approval' } },
  { format, kind: 'eval', payload: { title: 'Tone', prompt: 'Greet the driver', rubric: 'Polite', minScore: 0.8 } },
  { format, kind: 'load', payload: { title: 'Peak', url, users: 50, seconds: 30, maxMs: 500 } },
  { format, kind: 'resilience', payload: { title: 'Slow orders', url, fault: 'latency', expected: 'Shows a retry' } },
  { format, kind: 'voice', payload: { title: 'Booking', url, persona: 'A hurried caller', expected: 'You are booked' } },
];

// Loose so cases can build malformed documents.
function edited(source: object, edit: (draft: any) => void): any {
  const draft = structuredClone(source);
  edit(draft);
  return draft;
}

test('a browser plan round-trips through the envelope', () => {
  const rows = {
    title: 'Rows', url: '/demo', loginStatePath: 'playwright/.auth/reviewer.json',
    steps: [
      { action: 'fill', locator: { by: 'label', name: 'Name' }, value: 'Ada', parameter: 'driver' },
      { action: 'visible', locator: { by: 'text', name: 'Saved' } },
    ],
    rows: [{ name: 'First', values: { driver: 'Grace' } }],
  };
  for (const source of [plan, rows]) {
    const scenario = fromPlan(source);
    assert.deepEqual(scenario, { format, kind: 'browser', payload: source });
    assert.deepEqual(toPlan(JSON.parse(JSON.stringify(scenario))), source);
  }
});

test('typed stubs of every other kind round-trip but are not plans', () => {
  for (const stub of stubs) {
    assert.deepEqual(validateScenario(JSON.parse(JSON.stringify(stub))), stub);
    assert.throws(() => toPlan(stub), /Only a browser scenario/);
  }
});

test('validation returns a copy, so later edits to the input cannot reach it', () => {
  const input = structuredClone(stubs[0]);
  const scenario = validateScenario(input);
  input.payload.title = 'Changed after validation';
  assert.deepEqual(scenario, stubs[0]);
});

test('unknown kinds, other versions and malformed documents are rejected without echoing them', () => {
  const cyclic: any = {};
  cyclic.self = cyclic;
  for (const [input, message] of [
    [{ ...stubs[0], kind: 'synthetic-kind' }, /^Scenario kind /],
    [{ ...stubs[0], format: 'casewright-scenario/v2' }, /^Scenario format /],
    [{ ...stubs[0], format: undefined }, /^Scenario format /],
    [{ ...stubs[0], kind: 'db' }, /^Scenario payload/],
    [{ ...stubs[0], 'synthetic-field': 1 }, /^Scenario /],
    [{ format, kind: 'browser' }, /^Scenario payload /],
    [{ format, kind: 'browser', payload: { ...plan, steps: [] } }, /1 to 80 steps/],
    [edited(stubs[0], draft => { draft.payload.status = 600; }), /^Scenario payload\.status /],
    [edited(stubs[0], draft => { draft.payload.title = ' '; }), /^Scenario payload\.title /],
    [edited(stubs[0], draft => { draft.payload.title = 'Hidden\u202etext'; }), /^Scenario payload\.title /],
    [edited(stubs[0], draft => { draft.payload.title = '\ud800'; }), /^Scenario payload\.title /],
    [{ ...stubs[0], blueprint: { digest: 'synthetic' } }, /^Scenario blueprint\.digest /],
    [null, /^Scenario /], [undefined, /JSON data/], [cyclic, /JSON data/],
  ] as const) {
    assert.throws(() => validateScenario(input), (error: Error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /synthetic|self/);
      return true;
    });
  }
});

test('secrets in any scenario field are rejected without echoing them', () => {
  const key = 'sk-canary0000000000000';
  for (const input of [
    edited(fromPlan(plan), draft => { draft.payload.title = 'Use ' + key; }),
    ...stubs.flatMap(stub => Object.entries(stub.payload)
      .filter(([, value]) => typeof value === 'string')
      .map(([field]) => edited(stub, draft => { draft.payload[field] = key; }))),
    edited(stubs[1], draft => { draft.payload.query = 'SELECT 1 -- api_key=canary1'; }),
    edited(stubs[2], draft => { draft.payload.prompt = 'Send Bearer canary-token-1'; }),
    edited(stubs[0], draft => { draft.payload.url = 'https://user:canary@example.org'; }),
    edited(stubs[0], draft => { draft.payload.url = 'https://example.org/api?key=canary'; }),
    edited(stubs[0], draft => { draft.payload.url = 'https://example.org/reset/%74oken/canary'; }),
  ]) assert.throws(() => validateScenario(input), (error: Error) => {
    assert.doesNotMatch(error.message, /canary/);
    return true;
  });
});

test('every kind with a URL rejects sensitive paths and encoded secrets', t => {
  const before = process.env.MODEL_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = before;
  });
  process.env.MODEL_API_KEY = 'configured-canary';
  for (const address of ['example.org/reset/%74oken/canary', 'example.org/configured-canary', 'example.org/%63onfigured-canary',
    '%63onfigured-canary.example.org', 'example.org/%73k-canary0000000000000', 'example.org/%zz'])
    for (const source of [fromPlan(plan), ...stubs.filter(stub => 'url' in stub.payload)]) {
      const input = edited(source, draft => { draft.payload.url = 'https://' + address; });
      assert.throws(() => validateScenario(input), (error: Error) => {
        assert.doesNotMatch(error.message, /canary/);
        return true;
      }, `${source.kind} ${address}`);
    }
});

test('a host name that resembles a sensitive path segment is accepted', () => {
  const host = 'https://email.example.org';
  for (const url of [host, host + ':8080/orders']) {
    assert.equal(toPlan(fromPlan({ ...plan, url })).url, url);
    const api = { ...stubs[0], payload: { ...stubs[0].payload, url } };
    assert.deepEqual(validateScenario(api), api);
  }
});

test('the digest ignores key order and changes with every part of the scenario', () => {
  const scenario = { ...stubs[0], blueprint: { digest: blueprintDigest(blueprint) } };
  const { payload, ...envelope } = scenario;
  const reordered = { payload: Object.fromEntries(Object.entries(payload).reverse()), ...envelope };
  assert.match(scenarioDigest(scenario), /^[a-f0-9]{64}$/);
  assert.equal(scenarioDigest(reordered), scenarioDigest(scenario));
  assert.equal(scenarioDigest(fromPlan(plan)), scenarioDigest({ payload: plan, kind: 'browser', format }));
  const all = [scenario, fromPlan(plan), ...stubs,
    edited(scenario, draft => { draft.blueprint.digest = '0'.repeat(64); })];
  assert.equal(new Set(all.map(scenarioDigest)).size, all.length);
});

test('an approval digest holds only for the exact scenario it was issued for', () => {
  for (const scenario of [fromPlan(plan), ...stubs]) {
    const approved = scenarioDigest(scenario);
    assert.deepEqual(validateScenario(scenario, approved), scenario);
    const changed = edited(scenario, draft => { draft.payload.title += ' again'; });
    const linked = { ...scenario, blueprint: { digest: blueprintDigest(blueprint) } };
    for (const mutation of [changed, linked])
      assert.throws(() => validateScenario(mutation, approved), /Review and approve/);
    for (const tampered of ['', approved.toUpperCase() + '0', approved.replace(/^./, first => first === '0' ? '1' : '0')])
      assert.throws(() => validateScenario(scenario, tampered), /Review and approve/);
  }
});

test('a scenario cannot carry its own approval', () => {
  const approvedDigest = scenarioDigest(stubs[0]);
  assert.throws(() => validateScenario({ ...stubs[0], approvedDigest }), /^Error: Scenario /);
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { json, text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual, promisify } from 'node:util';
import typescript from 'typescript';
import { apiSpecDigest, compileApiSpec, runApiScenario, validateApiSpec, type ApiScenarioSpec } from '../src/api-runner.js';
import { evaluateAssertions, type ScenarioAssertion } from '../src/assertions.js';
import { recordCassette } from '../src/cassette.js';
import { proofStore } from '../src/proof-store.js';
import { scenarioDigest, type Scenario } from '../src/scenario.js';
import { apiRunner, RunnerRegistry, runScenario, type ScenarioRunOptions } from '../src/scenario-runner.js';

type JsonSchema = Extract<ScenarioAssertion, { check: 'schema' }>['schema'];

const credential = 'synthetic-desk-credential';
const session = 'synthetic-session-value';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

async function listen(t: TestContext, reply: (request: IncomingMessage) => Promise<Reply | undefined>) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const result = await reply(request);
    if (!result) return;
    response.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
    response.end(result.body === undefined ? '' : JSON.stringify(result.body));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, requests };
}

type Order = { id: number; item: string; quantity: number };

// Opening a desk takes the credential and returns a session, which every order request needs.
function orderServer(t: TestContext, { broken = false } = {}) {
  const orders = new Map<number, Order>();
  const created = new Map<string, Order>();
  let next = 7;
  return listen(t, async request => {
    const { method, url, headers } = request;
    if (url === '/desks')
      return headers.authorization === `Bearer ${credential}` ? { status: 201, body: { token: session } } : { status: 401 };
    if (headers.authorization !== `Bearer ${session}`) return { status: 401 };
    if (url === '/orders' && method === 'POST') {
      const key = String(headers['idempotency-key']);
      if (!created.has(key) || broken) {
        const order = { id: next++, ...await json(request) as Omit<Order, 'id'> };
        created.set(key, order);
        orders.set(order.id, order);
      }
      return { status: 201, body: created.get(key), headers: { 'x-desk': 'north' } };
    }
    if (url === '/orders') return { status: 200, body: { items: [...orders.values()] } };
    const id = Number(url.slice('/orders/'.length));
    if (!orders.has(id)) return { status: 404, body: { error: 'missing' } };
    if (method === 'PUT') orders.set(id, { id, ...await json(request) as Omit<Order, 'id'> });
    if (method !== 'DELETE') return { status: 200, body: orders.get(id) };
    orders.delete(id);
    return { status: 204 };
  });
}

const authorization = { Authorization: 'Bearer {{session}}' };
const crud: ApiScenarioSpec = {
  format: 'casewright-api-scenario/v1',
  steps: [
    {
      name: 'Open a desk', method: 'POST', path: '/desks', status: 201,
      headers: { Authorization: 'Bearer {{env.DESK_CREDENTIAL}}' }, extract: { session: '/body/token' },
    },
    {
      name: 'Create an order', method: 'POST', path: '/orders', status: 201, idempotent: true,
      headers: { ...authorization, 'Idempotency-Key': 'order-1' }, body: { item: 'lamp', quantity: 1 },
      extract: { order: '/body/id' },
      assertions: [
        { check: 'equals', path: '/headers/x-desk', value: 'north' },
        { check: 'schema', path: '/body', schema: {
          type: 'object', required: ['id', 'item'], additionalProperties: false,
          properties: { id: { type: 'integer', minimum: 1 }, item: { type: 'string' }, quantity: { type: 'integer' } },
        } },
      ],
    },
    {
      name: 'Change the order', method: 'PUT', path: '/orders/{{order}}', status: 200, headers: authorization,
      body: { item: 'lamp {{order}}', quantity: '{{order}}' },
      assertions: [{ check: 'equals', path: '/body', value: { id: 7, item: 'lamp 7', quantity: 7 } }],
    },
    {
      name: 'List the orders', method: 'GET', path: '/orders', status: 200, headers: authorization,
      assertions: [
        { check: 'oneOf', path: '/body/items/0/id', values: [7, 8] },
        { check: 'threshold', path: '/body/items/0/quantity', op: '>=', value: 7 },
        { check: 'matches', path: '/body/items/0/item', pattern: '^LAMP', flags: 'i' },
      ],
    },
    { name: 'Delete the order', method: 'DELETE', path: '/orders/{{order}}', status: 204, headers: authorization },
    { name: 'Find no order', method: 'GET', path: '/orders/{{order}}', status: 404, headers: authorization },
  ],
};

function scenarioFor(origin: string, spec = crud): Scenario {
  const [{ method, path, status }] = spec.steps;
  return {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Order lifecycle', url: origin + path, method, status },
  } as Scenario;
}

const approvalOf = (scenario: Scenario, spec: ApiScenarioSpec) => ({ scenario: scenarioDigest(scenario), spec: apiSpecDigest(spec) });

function run(origin: string, spec: ApiScenarioSpec, options: Partial<ScenarioRunOptions> = {},
  config: Partial<Parameters<typeof apiRunner>[0]> = {}) {
  const registry = new RunnerRegistry();
  const scenario = scenarioFor(origin, spec);
  registry.register(apiRunner({
    appOrigin: origin, spec, approved: approvalOf(scenario, spec), credentials: { DESK_CREDENTIAL: credential }, ...config,
  }));
  return runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario), ...options });
}

// A chain of one request, which most checks need.
function single(step: Partial<ApiScenarioSpec['steps'][number]> = {}, ...rest: ApiScenarioSpec['steps']): ApiScenarioSpec {
  return { ...crud, steps: [{ name: 'First', method: 'GET', path: '/first', status: 200, ...step }, ...rest] };
}

test('an approved chain carries values between requests and keeps credentials out of the proof', async t => {
  const { origin, requests } = await orderServer(t);
  const root = await mkdtemp(join(tmpdir(), 'api-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proofs = proofStore(root);
  const { proofId, ...result } = await run(origin, crud, { proofs });
  assert.equal(result.verdict, 'passed', result.message);
  assert.deepEqual(requests, [
    'POST /desks', 'POST /orders', 'POST /orders', 'PUT /orders/7', 'GET /orders', 'DELETE /orders/7', 'GET /orders/7',
  ]);
  const steps = result.evidence.steps as Record<string, unknown>[];
  assert.deepEqual(steps[4], {
    name: 'Delete the order', method: 'DELETE', path: '/orders/{{order}}', status: 204, passed: true,
    assertions: [{ check: 'equals', path: '/status', value: 204, passed: true }],
  });
  const proof = await text(await proofs.read(proofId, 'verdict.json'));
  for (const secret of [credential, session, 'Bearer']) assert.ok(!proof.includes(secret), secret);
});

test('a repeated request that changes its answer fails and stops the chain', async t => {
  const { origin, requests } = await orderServer(t, { broken: true });
  const result = await run(origin, crud);
  assert.equal(result.verdict, 'failed');
  assert.equal(result.message, 'Step "Create an order" failed at /idempotent.');
  assert.equal(requests.length, 3);
});

test('a wrong status, schema or header fails without quoting the response', async t => {
  const { origin } = await listen(t, async () => ({ status: 200, body: { id: 'private-value' }, headers: { 'x-desk': 'private-value' } }));
  const cases: [Partial<ApiScenarioSpec['steps'][number]>, string][] = [
    [{ status: 201 }, 'Step "First" expected status 201, received 200.'],
    [{ assertions: [{ check: 'schema', path: '/body/id', schema: { type: 'integer' } }] }, 'Step "First" failed at /body/id.'],
    [{ assertions: [{ check: 'equals', path: '/headers/x-desk', value: 'north' }] }, 'Step "First" failed at /headers/x-desk.'],
    [{ extract: { order: '/body/missing' } }, 'Step "First" has no usable value for {{order}} at /body/missing.'],
  ];
  for (const [step, message] of cases) {
    const result = await run(origin, single(step));
    assert.equal(result.verdict, 'failed');
    assert.equal(result.message, message);
    assert.ok(!JSON.stringify(result).includes('private-value'));
  }
});

test('other origins are blocked before any request', async t => {
  const { origin, requests } = await orderServer(t);
  for (const [url, appOrigin] of [
    ['https://example.org/desks', origin], [origin.replace('127.0.0.1', '192.168.0.1') + '/desks', origin],
    [origin + '/desks', ''], ['https://example.org/desks', 'https://example.org'],
    [origin.replace('127.0.0.1', 'localhost') + '/desks', origin], [origin + '/desks', 'http://127.0.0.1:1024'],
  ]) {
    const scenario = scenarioFor('');
    Object.assign(scenario.payload, { url });
    const registry = new RunnerRegistry();
    registry.register(apiRunner({
      appOrigin, spec: crud, approved: approvalOf(scenario, crud), credentials: { DESK_CREDENTIAL: credential },
    }));
    const result = await runScenario(scenario, { registry, approvedDigest: scenarioDigest(scenario) });
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, /configured local application/, url);
  }
  assert.deepEqual(requests, []);
});

test('redirects are not followed', async t => {
  const elsewhere = await listen(t, async () => ({ status: 200 }));
  const { origin } = await listen(t, async () => ({ status: 302, headers: { location: elsewhere.origin } }));
  const result = await run(origin, single({
    status: 302, assertions: [{ check: 'equals', path: '/headers/location', value: elsewhere.origin }],
  }));
  assert.equal(result.verdict, 'passed', result.message);
  assert.deepEqual(elsewhere.requests, []);
});

test('an extracted value cannot change which path is requested', async t => {
  let id: unknown;
  const { origin, requests } = await listen(t, async () => ({ status: 200, body: { id } }));
  const spec = single({ extract: { order: '/body/id' } }, { name: 'Second', method: 'DELETE', path: '/orders/{{order}}', status: 200 });
  for (id of ['', '.', '..', null, { nested: 1 }, ['7']]) {
    const result = await run(origin, spec);
    assert.equal(result.message, 'Step "First" has no usable value for {{order}} at /body/id.');
  }
  id = '../admin?all=1#x';
  assert.equal((await run(origin, spec)).verdict, 'passed');
  assert.deepEqual(requests.filter(request => request !== 'GET /first'), ['DELETE /orders/..%2Fadmin%3Fall%3D1%23x']);
});

test('an unapproved or changed specification and a missing credential stop the run before any request', async t => {
  const { origin, requests } = await orderServer(t);
  const approved = approvalOf(scenarioFor(origin), crud);
  for (const [config, message] of [
    [{ approved: { ...approved, spec: undefined } }, /Review and approve this API specification/],
    [{ approved: { ...approved, spec: apiSpecDigest(single()) } }, /changed after approval/],
    [{ credentials: {} }, /Provide a value for DESK_CREDENTIAL/],
    [{ spec: single(), approved: { ...approved, spec: apiSpecDigest(single()) } }, /first step must have the method, path and status/],
  ] as const) {
    const result = await run(origin, crud, {}, config);
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, message);
  }
  assert.deepEqual(requests, []);
});

test('calling the runner directly also needs both approvals', async t => {
  const { origin, requests } = await listen(t, async () => ({ status: 200 }));
  const spec = single();
  const scenario = scenarioFor(origin, spec);
  const approved = approvalOf(scenario, spec);
  const cases: [Partial<typeof approved> | undefined, RegExp][] = [
    [undefined, /Review and approve this scenario/],
    [{ ...approved, scenario: undefined }, /Review and approve this scenario/],
    [{ ...approved, spec: undefined }, /Review and approve this API specification/],
    [{ ...approved, scenario: scenarioDigest(scenarioFor(origin)) }, /does not match its approval/],
    [{ ...approved, spec: apiSpecDigest(crud) }, /changed after approval/],
  ];
  for (const [approval, message] of cases)
    await assert.rejects(runApiScenario(scenario, spec, { origin, approved: approval as typeof approved }), message);
  assert.deepEqual(requests, []);
  assert.equal((await runApiScenario(scenario, spec, { origin, approved })).passed, true);
});

test('malformed JSON fails without putting response text in the result or the proof', async t => {
  const server = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end('EXAMPLE broken');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const root = await mkdtemp(join(tmpdir(), 'api-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const proofs = proofStore(root);
  const { proofId, ...result } = await run('http://127.0.0.1:' + (server.address() as AddressInfo).port, single(), { proofs });
  assert.equal(result.message, 'Step "First" returned malformed JSON.');
  const proof = await text(await proofs.read(proofId, 'verdict.json'));
  for (const output of [JSON.stringify(result), proof]) assert.ok(!output.includes('EXAMPLE'));
});

test('a step can use every assertion that the engine allows, in a run and in an export', async t => {
  const { origin, requests } = await listen(t, async () => ({ status: 200 }));
  const assertions: ScenarioAssertion[] = Array.from({ length: 100 }, () => ({ check: 'equals', path: '/status', value: 200 }));
  for (const idempotent of [false, true]) {
    const spec = single({ idempotent, assertions });
    const result = await run(origin, spec);
    assert.equal(result.verdict, 'passed', result.message);
    const { run: runSpec } = await project(t, exported(origin, spec));
    const standalone = await runSpec();
    assert.ok(standalone.passed, standalone.output);
  }
  assert.equal(requests.length, 6);
  assert.throws(() => validateApiSpec(single({ assertions: [...assertions, assertions[0]] })), /Assertions must/);
});

test('a connection error never quotes the request headers', async t => {
  const { origin } = await listen(t, async () => ({ status: 200 }));
  const closed = createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const free = 'http://127.0.0.1:' + (closed.address() as AddressInfo).port;
  closed.close();
  await once(closed, 'close');
  const refused = await run(free, crud);
  assert.equal(refused.message, 'Step "Open a desk" could not run (ECONNREFUSED).');
  assert.ok(!JSON.stringify(refused).includes(credential));
  // A line break in a credential is refused by the client.
  const result = await run(origin, crud, {}, { credentials: { DESK_CREDENTIAL: 'a\nb' } });
  assert.equal(result.message, 'Step "Open a desk" could not run.');
});

test('cancellation and the deadline stop a request that never answers', async t => {
  const started = Promise.withResolvers<void>();
  const { origin, requests } = await listen(t, async () => started.resolve() as undefined);
  const controller = new AbortController();
  const cancelled = run(origin, single(), { signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.equal((await cancelled).message, 'Run cancelled.');
  const expired = await run(origin, single(), { timeoutMs: 200 });
  assert.equal(expired.message, 'The run exceeded its 200 ms deadline.');
  assert.equal(requests.length, 2);
  const scenario = scenarioFor(origin, single());
  const stopped = await runApiScenario(scenario, single(), { origin, approved: approvalOf(scenario, single()) }, AbortSignal.abort());
  assert.deepEqual(stopped, { passed: false, steps: [] });
});

test('unsafe and malformed specifications are rejected without quoting them', () => {
  const second = (step: object) => single({ extract: { order: '/body/id' } }, { ...crud.steps[4], ...step } as never);
  const cases: [string, unknown][] = [
    ['literal credential', single({ headers: { Authorization: 'Bearer hunter2' } })],
    ['plain credential', single({ headers: { 'X-Api-Key': 'hunter2' } })],
    ['literal beside a placeholder', single({ headers: { Authorization: 'Bearer {{env.DESK}} hunter2' } })],
    ['credential in a body', single({ method: 'POST', body: { login: { password: 'hunter2' } } })],
    ['number in a sensitive field', single({ method: 'POST', body: { pin: 4321 } })],
    ['personal data', single({ method: 'POST', body: { note: 'hunter2@example.org' } })],
    ['credential in a path', single({ path: '/first?token=hunter2' })],
    ['sensitive path', single({ path: '/password/hunter2' })],
    ['credential placeholder in a path', single({ path: '/{{env.DESK}}' })],
    ['other host', single({ path: '//hunter2.example.org/' })],
    ['absolute address', single({ path: 'http://hunter2.example.org/' })],
    ['dot segments', single({ path: '/a/../hunter2' })],
    ['encoded dot segments', single({ path: '/a/%2e%2e/hunter2' })],
    ['backslash', single({ path: '/\\hunter2' })],
    ['fragment', single({ path: '/first#hunter2' })],
    ['bad encoding', single({ path: '/%zz' })],
    ['value used before it exists', single({ path: '/{{order}}' })],
    ['value from the same step', single({ method: 'POST', headers: { 'X-Id': '{{order}}' }, extract: { order: '/body/id' } })],
    ['value named twice', second({ headers: {}, extract: { order: '/body/id' } })],
    ['value named like an object member', single({ extract: { constructor: '/body/id' } })],
    ['unknown placeholder', second({ headers: { 'X-Id': '{{ order }}' } })],
    ['placeholder in a field name', second({ headers: {}, body: { '{{order}}': 1 } })],
    ['hidden character', single({ headers: { 'X-Id': 'a\u202eb' } })],
    ['repeated header', single({ headers: { 'X-Id': 'a', 'x-id': 'b' } })],
    ['host header', single({ headers: { Host: 'hunter2.example.org' } })],
    ['body on GET', single({ body: { a: 1 } })],
    ['text body', single({ method: 'POST', body: 'hunter2' as never })],
    ['prototype key', single({ method: 'POST', body: JSON.parse('{"__proto__":{"a":1}}') })],
    ['unknown assertion path', single({ assertions: [{ check: 'equals', path: '/hunter2', value: 1 }] })],
    ['all headers at once', single({ assertions: [{ check: 'equals', path: '/headers', value: {} }] })],
    ['unknown extract path', single({ extract: { order: '/hunter2' } })],
    ['malformed extract path', single({ extract: { order: '/body/~2' } })],
    ['unknown field', { ...single(), hunter2: true }],
    ['approval inside the file', { ...single(), approved: true }],
    ['no steps', { ...single(), steps: [] }],
    ['not JSON', undefined],
  ];
  for (const [label, spec] of cases)
    assert.throws(() => validateApiSpec(spec), (error: Error) => !error.message.includes('hunter2'), label);
  assert.equal(JSON.stringify(validateApiSpec(crud).steps[1].assertions), JSON.stringify(crud.steps[1].assertions));
  const login = single({ method: 'POST', body: { password: '{{env.DESK}}', remember: true, pin: null } });
  assert.deepEqual(validateApiSpec(login), login);
});

test('credential headers follow the same policy as recorded cassettes', async () => {
  const names = [
    'Authorization', 'Proxy-Authorization', 'X-Authorization', 'X-Auth', 'X-Auth-Key', 'X-Session-Id', 'X-Desk-Session', 'X-Credentials',
    'Cookie', 'X-Api-Key', 'X-Access-Key', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-Id', 'Accept', 'X-Author',
  ];
  const recorder = recordCassette();
  await recorder.call('tool', 'headers', { headers: Object.fromEntries(names.map(name => [name, 'plain'])) }, async () => null);
  const [{ request }] = recorder.cassette().entries as unknown as { request: { headers: Record<string, string> } }[];
  for (const name of names) {
    const isPrivate = request.headers[name] !== 'plain';
    assert.equal(isPrivate, names.indexOf(name) < names.indexOf('Idempotency-Key'), name);
    for (const header of [name, name.toLowerCase(), name.toUpperCase()]) {
      const literal = () => validateApiSpec(single({ headers: { [header]: 'plain' } }));
      const expected = () => validateApiSpec(single({ assertions: [{ check: 'equals', path: '/headers/' + header, value: 'plain' }] }));
      for (const check of [literal, expected]) {
        if (isPrivate) assert.throws(check, /possible (?:credential|secret)/, header);
        else check();
      }
      validateApiSpec(single({ headers: { [header]: '{{env.DESK}}' } }));
    }
  }
  const schema = (node: JsonSchema) => single({ assertions: [{ check: 'schema', path: '/headers/x-session-id', schema: node }] });
  validateApiSpec(schema({ type: 'string', minLength: 1 }));
  assert.throws(() => validateApiSpec(schema({ anyOf: [{ const: 'plain' }] })), /possible credential/);
  assert.throws(() => validateApiSpec(single({ method: 'POST', body: { 'X-Session-Id': 'plain' } })), /possible credential/);
});

// Exported tests must work in a project that has only @playwright/test.
async function project(t: TestContext, code: string) {
  const folder = await mkdtemp(join(tmpdir(), 'api-spec-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await symlink(resolve('node_modules'), join(folder, 'node_modules'), 'junction');
  await writeFile(join(folder, 'orders.spec.ts'), code);
  const command = (args: string[], env: NodeJS.ProcessEnv = {}) => promisify(execFile)(process.execPath, args,
    { cwd: folder, env: { ...process.env, NODE_TEST_CONTEXT: undefined, CI: '1', ...env } })
    .then(({ stdout }) => ({ passed: true, output: stdout }), ({ stdout, stderr }) => ({ passed: false, output: String(stdout + stderr) }));
  return {
    typecheck: () => command([resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--noUnusedLocals', '--skipLibCheck',
      '--target', 'ES2022', '--module', 'NodeNext', '--types', 'node', 'orders.spec.ts']),
    run: (env?: NodeJS.ProcessEnv) => command([resolve('node_modules/@playwright/test/cli.js'), 'test', '--reporter=line'], env),
  };
}

function exported(origin: string, spec: ApiScenarioSpec) {
  const scenario = scenarioFor(origin, spec);
  return compileApiSpec(scenario, spec, { origin, approved: approvalOf(scenario, spec) });
}

test('an exported spec compiles, passes on its own and finds the same defect', async t => {
  const healthy = await orderServer(t);
  const code = exported(healthy.origin, crud);
  assert.equal(code, exported(healthy.origin, structuredClone(crud)));
  for (const secret of [credential, session, 'casewright']) assert.ok(!code.includes(secret), secret);
  const { typecheck, run: runSpec } = await project(t, code);
  const compiled = await typecheck();
  assert.ok(compiled.passed, compiled.output);
  const passing = await runSpec({ DESK_CREDENTIAL: credential });
  assert.ok(passing.passed, passing.output);
  assert.equal(healthy.requests.length, 7);
  const missing = await runSpec({ DESK_CREDENTIAL: '' });
  assert.ok(!missing.passed);
  assert.match(missing.output, /Set DESK_CREDENTIAL/);

  const broken = await orderServer(t, { broken: true });
  const failing = await (await project(t, exported(broken.origin, crud))).run({ DESK_CREDENTIAL: credential });
  assert.ok(!failing.passed);
  assert.match(failing.output, /Create an order/);
  assert.equal(broken.requests.length, 3);
});

test('a credential that only a later step needs is checked before the first request', async t => {
  const { origin, requests } = await listen(t, async () => ({ status: 200 }));
  const spec = single({ method: 'POST' }, {
    name: 'Clean up', method: 'DELETE', path: '/first', status: 200, headers: { Authorization: 'Bearer {{env.CLEANUP_CREDENTIAL}}' },
  });
  assert.match((await run(origin, spec)).message, /Provide a value for CLEANUP_CREDENTIAL/);
  const { run: runSpec } = await project(t, exported(origin, spec));
  const missing = await runSpec({ CLEANUP_CREDENTIAL: '' });
  assert.ok(!missing.passed);
  assert.match(missing.output, /Set CLEANUP_CREDENTIAL/);
  assert.deepEqual(requests, []);
  const complete = await runSpec({ CLEANUP_CREDENTIAL: credential });
  assert.ok(complete.passed, complete.output);
  assert.deepEqual(requests, ['POST /first', 'DELETE /first']);
});

test('exporting needs the approval of both the scenario and the specification', () => {
  const origin = 'http://127.0.0.1:4010';
  const scenario = scenarioFor(origin);
  const approval = approvalOf(scenario, crud);
  for (const missing of [{ ...approval, scenario: undefined }, { ...approval, spec: undefined }])
    assert.throws(() => compileApiSpec(scenario, crud, { origin, approved: missing }), /Review and approve/);
  assert.throws(() => compileApiSpec(scenario, single(), { origin, approved: approval }), /changed after approval/);
  const edited = scenarioFor(origin);
  edited.payload.title = 'Edited';
  assert.throws(() => compileApiSpec(edited, crud, { origin, approved: approval }), /does not match its approval/);
});

test('exporting is limited to the configured local application', () => {
  for (const [target, origin] of [
    ['https://example.org', 'http://127.0.0.1:4010'], ['http://127.0.0.1:4011', 'http://127.0.0.1:4010'],
    ['https://example.org', 'https://example.org'], ['http://127.0.0.1:4010', ''],
  ]) {
    const scenario = scenarioFor(target);
    assert.throws(() => compileApiSpec(scenario, crud, { origin, approved: approvalOf(scenario, crud) }), /configured local application/, target);
  }
});

test('exported text stays data', async t => {
  const tricky = 'a`${process.exit(1)}` "\\ */ {x}';
  const bodies: unknown[] = [];
  const { origin } = await listen(t, async request => {
    if (request.method === 'POST') bodies.push([request.headers['x-note'], await json(request)]);
    return { status: 200, body: { id: 5, text: tricky } };
  });
  const spec = single(
    { name: tricky, extract: { delete: '/body/id' } },
    {
      name: '</script>', method: 'POST', path: '/orders?from={{delete}}', status: 200, headers: { 'X-Note': tricky + '{{delete}}' },
      body: { [tricky]: [tricky, tricky + '{{delete}}{{delete}}', '{{delete}}', null] },
      assertions: [{ check: 'equals', path: '/body', value: { id: 5, text: tricky } }],
    },
  );
  assert.equal((await run(origin, spec)).verdict, 'passed');
  const { run: runSpec, typecheck } = await project(t, exported(origin, spec));
  const compiled = await typecheck();
  assert.ok(compiled.passed, compiled.output);
  const result = await runSpec();
  assert.ok(result.passed, result.output);
  assert.deepEqual(bodies[0], [tricky + '5', { [tricky]: [tricky, tricky + '55', 5, null] }]);
  assert.deepEqual(bodies[1], bodies[0]);
});

test('the exported schema check agrees with the assertion engine', () => {
  const formats = ['email', 'uri', 'uuid', 'date-time', 'date', 'time', 'ipv4', 'ipv6'] as const;
  const schemas: JsonSchema[] = [
    {}, { const: 1 }, { type: 'string', const: 'a' }, { enum: ['a', null, 2] }, { type: 'boolean' }, { type: 'null' },
    { type: 'string', minLength: 2, maxLength: 3 }, { type: 'string', pattern: '^\\p{L}.$' },
    { type: 'number', minimum: 1, maximum: 5 }, { type: 'number', exclusiveMinimum: 1, exclusiveMaximum: 5 },
    { type: 'number', multipleOf: 0.1 }, { type: 'integer' }, { type: 'integer', multipleOf: 2 },
    { anyOf: [{ type: 'string' }, { type: 'null' }] }, { oneOf: [{ type: 'number' }, { type: 'integer' }] },
    { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 2 }, { type: 'array', items: {}, uniqueItems: true },
    { type: 'object' }, { type: 'object', properties: { a: { type: 'integer' }, b: {} }, required: ['a'] },
    { type: 'object', properties: { a: {} }, required: ['a'], additionalProperties: false },
    { type: 'object', properties: { constructor: {} }, required: ['constructor'] },
    { type: 'object', properties: { a: {} }, additionalProperties: { type: 'string' } },
    ...formats.map((format): JsonSchema => ({ type: 'string', format })),
  ];
  const values: unknown[] = [
    null, true, 0, -0, 1, 1.5, 2, 5, 0.3, 1e300, 2 ** 53, '', 'a', 'é1', '😀x', 'abcd', [], [1], [1, 1], [1, 2, 3], ['1', 1],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }], {}, { a: 1 }, { a: 'x' }, { a: 1, b: null }, { a: null, c: 1 }, { a: null, c: 'x' }, { constructor: 1 },
    'desk@example.org', 'http://127.0.0.1/a', ' http://a ', 'http:', '123e4567-e89b-42d3-a456-426614174000', '2026-02-29', '2024-02-29',
    '2024-02-29T10:00:00Z', '2024-02-29T10:00:00', '2024-02-29T10:00+01:00', '10:00:00Z', '10:00:00', '10.0.0.1', '10.0.0.256', '::1', '::g', '::ffff:1.2.3.4',
  ];
  const everySchema = schemas.map((schema): ScenarioAssertion => ({ check: 'schema', path: '/body', schema }));
  const code = typescript.transpile(exported('http://127.0.0.1:4010', single({ assertions: everySchema })), { target: typescript.ScriptTarget.ES2022 });
  const helpers = code.slice(code.indexOf('const formats'), code.lastIndexOf('test('));
  const matches = new Function('isDeepStrictEqual', helpers + '\nreturn matchesSchema;')(isDeepStrictEqual);
  for (const schema of schemas) for (const value of values) {
    const [{ passed }] = evaluateAssertions(value, [{ check: 'schema', path: '', schema }]);
    assert.equal(matches(schema, JSON.parse(JSON.stringify(value))), passed, JSON.stringify([schema, value]));
  }
});

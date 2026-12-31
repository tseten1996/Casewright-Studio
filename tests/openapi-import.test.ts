import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { evaluateAssertions } from '../src/assertions.js';
import { openProjects } from '../src/projects.js';
import { importSource, parseRecording } from '../src/importer.js';
import { Coverage } from '../src/openapi-coverage.js';
import { type ContractBreakingChange, diffOpenApiContracts, importOpenApi } from '../src/openapi-import.js';
import { Specification } from '../src/openapi-spec.js';

type Json = Record<string, unknown>;

const jsonBody = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const spec = (paths: Json, extra: Json = {}) => ({
  openapi: '3.1.0', info: { title: 'Orders', version: '1' }, servers: [{ url: 'http://127.0.0.1:4000/v1/' }], paths, ...extra,
});
// One GET /orders that answers 200 with this schema.
const responding = (schema: unknown, extra?: Json) =>
  spec({ '/orders': { get: { responses: { 200: jsonBody(schema) } } } }, extra);
const load = (document: unknown) => importOpenApi(JSON.stringify(document));

function accepts(document: unknown, payload: unknown) {
  const [{ assertions }] = load(document).drafts;
  assert.equal(assertions.length, 1);
  return evaluateAssertions(payload, assertions)[0].passed;
}

test('a YAML specification becomes draft api scenarios with schema assertions', () => {
  const { drafts, warnings } = importOpenApi(`
openapi: 3.0.3
info: { title: Orders, version: '1' }
servers: [{ url: 'http://127.0.0.1:4000/v1' }]
paths:
  /orders:
    get:
      responses:
        '404': { description: Missing }
        '200':
          description: Orders
          content:
            application/json:
              schema: { type: array, items: { $ref: '#/components/schemas/Order' } }
    delete:
      responses: { 204: { description: Deleted } }
components:
  schemas:
    Order:
      type: object
      description: An order
      required: [id]
      properties:
        id: { type: integer, format: int64 }
        note: { type: string, nullable: true }
`);
  assert.deepEqual(warnings, []);
  assert.deepEqual(JSON.parse(JSON.stringify(drafts)), [
    {
      scenario: { format: 'casewright-scenario/v1', kind: 'api', payload: {
        title: 'GET /orders', url: 'http://127.0.0.1:4000/v1/orders', method: 'GET', status: 200,
      } },
      assertions: [{ check: 'schema', path: '', schema: { type: 'array', items: {
        type: 'object', required: ['id'],
        properties: { id: { type: 'integer' }, note: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
      } } }],
    },
    {
      scenario: { format: 'casewright-scenario/v1', kind: 'api', payload: {
        title: 'DELETE /orders', url: 'http://127.0.0.1:4000/v1/orders', method: 'DELETE', status: 204,
      } },
      assertions: [],
    },
  ]);
  assert.equal(evaluateAssertions([{ id: 1, note: null }], drafts[0].assertions)[0].passed, true);
  assert.equal(evaluateAssertions([{ id: 'one' }], drafts[0].assertions)[0].passed, false);
});

test('allOf members are merged and oneOf keeps the constraints beside it', () => {
  const document = responding({
    allOf: [
      { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      { $ref: '#/components/schemas/Payment' },
    ],
  }, { components: { schemas: { Payment: {
    type: 'object', required: ['kind'], properties: { kind: { type: 'string' } },
    oneOf: [
      { properties: { card: { type: 'string' } }, required: ['card'] },
      { properties: { iban: { type: 'string' } }, required: ['iban'] },
    ],
  } } } });
  assert.deepEqual(load(document).warnings, []);
  assert.equal(accepts(document, { id: 1, kind: 'a', card: 'x' }), true);
  assert.equal(accepts(document, { kind: 'a', card: 'x' }), false);
  assert.equal(accepts(document, { id: 1, card: 'x' }), false);
  assert.equal(accepts(document, { id: 1, kind: 'a' }), false);
  assert.equal(accepts(document, { id: 1, kind: 'a', card: 'x', iban: 'y' }), false);
});

test('a constraint that cannot be checked is left out with a warning and never rejects a valid body', () => {
  const cases: [schema: Json, valid: unknown][] = [
    [{ type: 'object', patternProperties: { '^x': {} }, additionalProperties: false }, { x1: 1 }],
    [{ type: 'array', prefixItems: [{ type: 'string' }], items: false }, ['a']],
    [{ oneOf: [{ type: 'object', not: { required: ['a'] } }, { type: 'object', required: ['a'] }] }, { a: 1 }],
    [{ allOf: [{ properties: { a: {} }, additionalProperties: false }, { properties: { b: {} } }] }, { a: 1 }],
    [{ type: 'string', pattern: '(' }, 'x'],
    [{ enum: [{ a: 1 }] }, { a: 1 }],
  ];
  for (const [schema, valid] of cases) {
    const document = responding(schema);
    assert.deepEqual(load(document).warnings,
      ['GET /orders: Part of the response schema cannot be checked and was left out.'], JSON.stringify(schema));
    assert.equal(accepts(document, valid), true, JSON.stringify(schema));
  }
});

test('an OpenAPI 3.0 exclusive limit is a flag and keywords beside a reference are ignored', () => {
  const document = { ...responding({ $ref: '#/components/schemas/Total', type: 'string' }, { components: { schemas: {
    Total: { type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 9, exclusiveMaximum: false },
  } } }), openapi: '3.0.3' };
  assert.deepEqual([0, 1, 9, 10].map(value => accepts(document, value)), [false, true, true, false]);
});

test('a response body never requires a write-only field', () => {
  assert.equal(accepts(responding({
    type: 'object', required: ['id', 'note'], properties: { id: {}, note: { type: 'string', writeOnly: true } },
  }), { id: 1 }), true);
});

test('a recursive schema is checked up to the point where it repeats', () => {
  const document = responding({ $ref: '#/components/schemas/Tree' }, { components: { schemas: { Tree: {
    type: 'object', required: ['name'],
    properties: { name: { type: 'string' }, left: { $ref: '#/components/schemas/Tree' }, right: { $ref: '#/components/schemas/Tree' } },
  } } } });
  assert.equal(load(document).warnings.length, 1);
  assert.equal(accepts(document, { name: 'a', left: { name: 'b' } }), true);
  assert.equal(accepts(document, { left: {} }), false);
});

test('missing request details are reported and unsafe addresses are skipped without being quoted', () => {
  const ok = { responses: { 200: {} } };
  const { drafts, warnings } = load(spec({
    '/orders/{id}': { parameters: [{ name: 'id', in: 'path', required: true }], get: ok },
    '/orders': { post: { ...ok, requestBody: { required: true, content: {} } } },
    '/auth/login': { post: ok },
    '/events': { get: { responses: { 500: {} } }, trace: ok },
  }, { servers: undefined }));
  assert.deepEqual(drafts.map(({ scenario }) => scenario.payload), [
    { title: 'GET /orders/{id}', url: 'http://127.0.0.1/orders/{id}', method: 'GET', status: 200 },
    { title: 'POST /orders', url: 'http://127.0.0.1/orders', method: 'POST', status: 200 },
  ]);
  assert.deepEqual(warnings, [
    'No absolute server address was found, so drafts use http://127.0.0.1. Set the test address before approval.',
    'GET /orders/{id}: Add the path values, required parameters or request body before approval.',
    'POST /orders: Add the path values, required parameters or request body before approval.',
    'Operations skipped: 3. Each has an unsupported address, method or response, or a possible credential.',
  ]);
});

test('a possible secret in a schema drops its assertion and is not repeated', () => {
  const secret = 'sk-' + 'a1'.repeat(12);
  const result = load(responding({ type: 'string', enum: [secret] }));
  assert.deepEqual(result.drafts[0].assertions, []);
  assert.deepEqual(result.warnings, ['GET /orders: The response schema was left out because it may contain sensitive data or is not valid.']);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('external references are rejected anywhere in a specification without a request', t => {
  const fetched = t.mock.method(globalThis, 'fetch', () => { throw new Error('No request expected'); });
  for (const $ref of [
    'http://169.254.169.254/latest/meta-data', 'https://example.org/schema.json#/Order', '//example.org/a',
    'file:///etc/passwd', '../other.yaml', '',
  ]) {
    for (const document of [
      responding({ type: 'object', properties: { a: { $ref } } }),
      spec({ '/orders': { $ref } }),
      responding({}, { components: { schemas: { Unused: { $ref } } } }),
    ])
      assert.throws(() => load(document), { message: 'The specification uses an external $ref. Bundle it into one file first.' });
  }
  assert.equal(fetched.mock.callCount(), 0);
});

test('oversized, malformed and unsupported specifications are rejected without quoting them', () => {
  const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
  const cases: [source: unknown, message: RegExp][] = [
    ['#'.repeat(2 * 1024 * 1024 + 1), /larger than 2 MiB/],
    ['é'.repeat(1024 * 1024 + 1), /larger than 2 MiB/],
    [undefined, /must be text/],
    ['{"openapi": "3.1.0", marker', /not valid JSON or YAML/],
    ['openapi: 3.1.0\npaths: [marker', /not valid JSON or YAML/],
    ['a: &a [x,x,x,x,x,x,x,x,x]\n' + 'bcdefghi'.replace(/./g, (key, i) =>
      `${key}: &${key} [${Array(9).fill('*' + 'abcdefgh'[i])}]\n`) + 'openapi: 3.1.0', /not valid JSON or YAML|too large/],
    ['swagger: "2.0"', /OpenAPI 3/],
    ['openapi: 4.0.0', /OpenAPI 3/],
    ['[]', /OpenAPI 3/],
    [`{"openapi":"3.1.0","x":${nested(5000)}}`, /nested too deeply/],
    ['{"openapi":"3.1.0","paths":[]}', /not a valid OpenAPI/],
    ['{"openapi":"3.1.0","paths":{"/a":{"get":"marker"}}}', /not a valid OpenAPI/],
    ['{"openapi":"3.1.0"}', /no operations/],
    [JSON.stringify(responding({ $ref: '#/components/marker' })), /\$ref in the specification cannot be resolved/],
    [JSON.stringify(responding({ $ref: '#/x' }, { x: { $ref: '#/x' } })), /\$ref in the specification cannot be resolved/],
  ];
  for (const [source, message] of cases)
    assert.throws(() => importOpenApi(source as string), (error: Error) => message.test(error.message) && !error.message.includes('marker'),
      String(source).slice(0, 60));
});

test('references that expand without end are cut short, and too many of them are refused', () => {
  const schemas = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`S${i}`, i === 29 ? {} : {
    type: 'object', properties: Object.fromEntries(['a', 'b', 'c'].map(key => [key, { $ref: `#/components/schemas/S${i + 1}` }])),
  }]));
  const operation = { get: { responses: { 200: jsonBody({ $ref: '#/components/schemas/S0' }) } } };
  const repeated = (count: number) =>
    spec(Object.fromEntries(Array.from({ length: count }, (_, i) => [`/orders${i}`, operation])), { components: { schemas } });
  assert.equal(load(repeated(1)).warnings.length, 1);
  assert.equal(accepts(repeated(1), { a: { a: 1 } }), false);
  assert.throws(() => load(repeated(400)), /too large/);
});

const diff = (before: unknown, after: unknown) => diffOpenApiContracts(JSON.stringify(before), JSON.stringify(after));
const summary = (changes: ContractBreakingChange[]) =>
  changes.map(({ kind, severity, location }) => [kind, severity, location].filter(Boolean).join(' '));
const order = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required });

test('a removed endpoint is a high severity change that names its verified and inferred dependents', async t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const { graph } = store;
  const fact = { source: 'openapi-diff-test', version: 1 };
  const endpoint = { kind: 'api_endpoint', key: 'GET /v1/orders/{id}' } as const;
  const scenario = { kind: 'scenario', key: 'project/orders' } as const;
  const file = { kind: 'file', key: 'src/client.ts' } as const;
  await graph.upsertNodes([endpoint, scenario, file].map(entity => ({ ...entity, ...fact })));
  await graph.upsertEdges([
    { from: scenario, to: endpoint, confidence: 'inferred', ...fact },
    { from: file, to: endpoint, confidence: 'verified', ...fact },
  ]);
  const operation = { responses: { 200: jsonBody({}) } };
  const before = JSON.stringify(spec({ '/orders/{id}': { get: operation, delete: operation } }));
  const after = JSON.stringify(spec({ '/orders/{order}': { delete: operation } }));
  assert.deepEqual(await diffOpenApiContracts(before, after, graph), [{
    kind: 'endpoint-removed', severity: 'high', endpoint: 'GET /orders/{id}',
    dependents: [{ ...file, confidence: 'verified' }, { ...scenario, confidence: 'inferred' }],
  }]);
});

test('response changes that can break a consumer are flagged with their location', async () => {
  const cases: [before: unknown, after: unknown, expected: string[]][] = [
    [order({ id: {}, name: {} }), order({ id: {} }), ['response-field-removed high 200 /name']],
    [order({ id: {} }, ['id']), order({ id: {} }), ['response-field-optional medium 200 /id']],
    [order({ id: { type: 'integer' } }), order({ id: { type: 'string' } }), ['response-type-changed high 200 /id']],
    [{ type: 'number' }, { type: 'integer' }, ['response-type-narrowed medium 200']],
    [{ type: ['string', 'null'] }, { type: 'string' }, ['response-type-narrowed medium 200']],
    [{ type: 'string' }, { type: 'string', enum: ['a'] }, ['response-type-narrowed medium 200']],
    [{ enum: ['a', 'b'] }, { enum: ['a'] }, ['response-type-narrowed medium 200']],
    [{ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'string' }, ['response-type-narrowed medium 200']],
    [{ enum: ['a'] }, { enum: ['a', 'b'] }, ['response-type-widened medium 200']],
    [{ type: 'string' }, { type: 'string', nullable: true }, ['response-type-widened medium 200']],
    [{ type: 'array', items: order({ 'a/b': {} }) }, { type: 'array', items: order({}) }, ['response-field-removed high 200 /*/a~1b']],
    [{ allOf: [order({ id: {} }), order({ name: {} })] }, order({ id: {} }), ['response-field-removed high 200 /name']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(responding(before), responding(after))), expected, JSON.stringify([before, after]));
});

test('a removed success response or JSON body is flagged', async () => {
  const get = (responses: Json) => spec({ '/orders': { get: { responses } } });
  const body = jsonBody({ type: 'string' });
  assert.deepEqual(summary(await diff(get({ 200: body, 404: body }), get({ 201: body }))), ['response-removed high 200']);
  assert.deepEqual(summary(await diff(get({ 200: body }), get({ 200: {} }))), ['response-removed high 200']);
  assert.deepEqual(await diff(get({ 200: body, 404: body }), get({ '2XX': body })), []);
});

test('new required request fields are flagged', async () => {
  const post = (operation: Json) => spec({ '/orders': { post: { responses: { 201: {} }, ...operation } } });
  const body = (schema: unknown, required = true) => post({ requestBody: { required, ...jsonBody(schema) } });
  const query = (required: boolean) => post({ parameters: [{ name: 'limit', in: 'query', required }] });
  const cases: [before: unknown, after: unknown, expected: string[]][] = [
    [body(order({ a: {} })), body(order({ a: {}, b: {} }, ['b'])), ['request-field-required high body /b']],
    [body(order({ a: {} })), body(order({ a: {} }, ['a'])), ['request-field-required high body /a']],
    [body(order({ a: order({}) })), body(order({ a: order({ b: {} }, ['b']) })), ['request-field-required high body /a/b']],
    [post({}), query(true), ['request-field-required high query parameter limit']],
    [query(false), query(true), ['request-field-required high query parameter limit']],
    [body({}, false), body({}), ['request-field-required high body']],
    [post({}), body(order({ a: {} }, ['a'])), ['request-field-required high body']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('backward-compatible changes are not flagged', async () => {
  const before = spec({ '/orders/{id}': { post: {
    parameters: [{ name: 'id', in: 'path', required: true }],
    requestBody: jsonBody(order({ a: {} }, ['a'])), responses: { 200: jsonBody(order({ id: { type: 'integer' } })) },
  } } });
  const after = spec({
    '/orders/{order}': { post: {
      parameters: [{ name: 'order', in: 'path', required: true }, { name: 'limit', in: 'query' }],
      requestBody: jsonBody(order({ a: {}, b: {}, c: order({ d: {} }, ['d']), e: { readOnly: true } }, ['e'])),
      responses: { 200: jsonBody({ $ref: '#/components/schemas/Order' }), 409: {} },
    } },
    '/items': { get: { responses: {} } },
  }, { components: { schemas: { Order: order({ id: { type: 'integer', description: 'The order' }, name: {} }, ['id', 'name']) } } });
  assert.deepEqual(await diff(before, after), []);
  assert.deepEqual(await diff(after, after), []);
});

test('a comparison of recursive schemas ends', async () => {
  const tree = (properties: Json) => responding({ $ref: '#/components/schemas/Tree' }, { components: { schemas: { Tree: order({
    ...properties, left: { $ref: '#/components/schemas/Tree' }, right: { oneOf: [{ $ref: '#/components/schemas/Tree' }, { type: 'null' }] },
  }) } } });
  assert.deepEqual(summary(await diff(tree({ name: {} }), tree({}))),
    ['response-field-removed high 200 /name', 'response-field-removed high 200 /right/name']);
});

test('a comparison rejects unsafe specifications and never repeats a possible secret', async () => {
  const good = responding({});
  await assert.rejects(diff(good, responding({ $ref: 'http://169.254.169.254/' })), /external \$ref/);
  await assert.rejects(diffOpenApiContracts('#'.repeat(2 * 1024 * 1024 + 1), JSON.stringify(good)), /larger than 2 MiB/);
  const secret = 'sk-' + 'a1'.repeat(12);
  await assert.rejects(diff(responding(order({ [secret]: {} })), responding(order({}))),
    (error: Error) => /possible secret/.test(error.message) && !error.message.includes(secret));
});

test('the importer sends specifications and recordings to their own parsers', () => {
  const yaml = `# Orders\n---\ninfo: { title: Orders }\nopenapi: 3.1.0\npaths: { /orders: { get: { responses: { 200: {} } } } }`;
  const json = JSON.stringify(responding({ type: 'string' }), null, 2);
  for (const source of [yaml, json, '\uFEFF' + json])
    assert.deepEqual(importSource(source), { kind: 'openapi', ...importOpenApi(source) });

  // Text about a specification inside a recording does not change what it is.
  const recording = "await page.goto('/demo');\nawait page.getByLabel('Item').fill(`\nopenapi: 3.1.0`);";
  const imported = importSource(recording);
  assert.equal(imported.kind, 'recording');
  assert.equal('steps' in imported && imported.steps.length, parseRecording(recording).steps.length);
});

test('the importer rejects unsafe specifications and other data', () => {
  assert.throws(() => importSource('swagger: "2.0"\npaths: {}'), /Only OpenAPI 3/);
  assert.throws(() => importSource(JSON.stringify(responding({ $ref: 'http://127.0.0.1:1/secret' }))), /external \$ref/);
  assert.throws(() => importSource('openapi: 3.1.0\n' + '#'.repeat(2 * 1024 * 1024)), /larger than 2 MiB/);
  assert.throws(() => importSource('{"title": "Not a specification"}'), /^Error: Line 1/);
  assert.throws(() => importSource(undefined), /^Error: Line 1/);
});

test('the order of allOf clauses never changes a comparison', async () => {
  const cases: [clauses: Json[], before: Json, expected: string[]][] = [
    [[{ type: 'number' }, { type: 'integer' }], { type: 'number' }, ['response-type-narrowed medium 200']],
    [[{ type: ['string', 'null'] }, { type: ['string', 'integer'] }], { type: 'string' }, []],
    [[{ enum: ['a', 'b'] }, { enum: ['b', 'c'] }], { enum: ['a', 'b'] }, ['response-type-narrowed medium 200']],
    [[{ enum: ['a', 'b'] }, { const: 'b' }], { const: 'b' }, []],
    [[{ enum: ['a', 1] }, { type: 'string' }], { enum: ['a'] }, []],
    [[{ type: 'array', items: { type: 'number' } }, { items: { type: 'integer' } }], { type: 'array', items: { type: 'number' } },
      ['response-type-narrowed medium 200 /*']],
    [[{ oneOf: [{ type: 'string' }, { type: 'integer' }] }, { oneOf: [{ type: 'integer' }, { type: 'boolean' }] }],
      { anyOf: [{ type: 'integer' }, { type: 'string' }] }, ['response-type-narrowed medium 200']],
    [[{ type: 'string', nullable: true }, { nullable: false }], { type: 'string' }, ['response-type-widened medium 200']],
  ];
  for (const [clauses, before, expected] of cases) {
    const [forward, reversed] = [clauses, clauses.toReversed()].map(allOf => responding({ allOf }));
    for (const after of [forward, reversed])
      assert.deepEqual(summary(await diff(responding(before), after)), expected, JSON.stringify([before, clauses]));
    assert.deepEqual(await diff(forward, reversed), [], JSON.stringify(clauses));
    assert.deepEqual(await diff(reversed, forward), [], JSON.stringify(clauses));
  }
});

test('constraints beside listed values never make oneOf reject a valid body', () => {
  const limited = responding({ oneOf: [{ enum: ['alpha', 'beta'], maxLength: 4 }, { const: 'alpha' }] });
  assert.equal(accepts(limited, 'alpha'), true);
  assert.equal(accepts(limited, 'gamma'), false);
  assert.equal(load(limited).warnings.length, 1);
  const typed = responding({ oneOf: [{ type: 'string', enum: ['a', 1] }, { const: 1 }] });
  assert.deepEqual(load(typed).warnings, []);
  assert.deepEqual(['a', 1, 2].map(value => accepts(typed, value)), [true, true, false]);
});

test('each status in either version is compared by exact, range and default precedence', async () => {
  const get = (responses: Record<string, Json>) => spec({ '/orders': { get: {
    responses: Object.fromEntries(Object.entries(responses).map(([status, schema]) => [status, jsonBody(schema)])),
  } } });
  const number = { type: 'number' }, integer = { type: 'integer' }, text = { type: 'string' };
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [get({ '2XX': number }), get({ '2XX': number, 200: integer }), ['response-type-narrowed medium 200']],
    [get({ '2XX': number }), get({ '2XX': number, 200: number }), []],
    [get({ '2XX': number, 200: integer }), get({ '2XX': number }), ['response-type-widened medium 200']],
    [get({ default: text, '2XX': number }), get({ default: text, '2XX': number, 200: number, 404: text }), []],
    [get({ default: text }), get({ default: text, '4XX': number }), ['response-type-changed high 4XX']],
    [get({ 200: number }), get({ 200: number, 201: text }), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('a JSON body without a schema is compared as an unconstrained body', async () => {
  const post = (media: Json) => spec({ '/orders': { post: {
    requestBody: { content: { 'application/json': media } }, responses: { 201: {} },
  } } });
  assert.deepEqual(summary(await diff(post({}), post({ schema: order({ id: {} }, ['id']) }))), ['request-field-required high body /id']);
  assert.deepEqual(await diff(post({}), post({ schema: order({ id: {} }) })), []);
});

test('indented and flow YAML reach the specification parser through both entry points', () => {
  const block = 'openapi: 3.1.0\npaths:\n  /orders:\n    get: { responses: { 200: {} } }';
  const flow = '{openapi: 3.1.0, paths: {/orders: {get: {responses: {200: {}}}}}}';
  for (const source of [block.replace(/^/gm, '  '), '  # Orders\n' + block, flow, '\n' + flow, '---\n' + flow, '--- ' + flow]) {
    const imported = importOpenApi(source);
    assert.equal(imported.drafts.length, 1, source);
    assert.deepEqual(importSource(source), { kind: 'openapi', ...imported }, source);
  }
  assert.equal(importSource("  await page.goto('/demo');").kind, 'recording');
});

test('null sections are rejected before a comparison, and empty paths remove every endpoint', async () => {
  const good = responding({});
  for (const malformed of [spec(null), spec({ '/orders': { get: { responses: null } } }), spec({ '/orders': { get: { responses: { 200: null } } } }), responding(null)]) {
    await assert.rejects(diff(good, malformed), /not a valid OpenAPI/);
    await assert.rejects(diff(malformed, good), /not a valid OpenAPI/);
  }
  assert.deepEqual(summary(await diff(good, spec({}))), ['endpoint-removed high']);
});

test('JSON bodies are matched by media type, whatever their order', async () => {
  const media = (...entries: [type: string, schema: Json][]) =>
    ({ content: Object.fromEntries(entries.map(([type, schema]) => [type, { schema }])) });
  const get = (body: Json) => spec({ '/orders': { get: { responses: { 200: body } } } });
  const post = (body: Json) => spec({ '/orders': { post: { requestBody: body, responses: { 201: {} } } } });
  const plain = 'application/json', custom = 'application/vnd.orders+json';
  const number = { type: 'number' }, integer = { type: 'integer' }, text = { type: 'string' };
  const before = get(media([plain, text], [custom, number]));

  assert.deepEqual(summary(await diff(before, get(media([plain, text], [custom, integer])))),
    ['response-type-narrowed medium 200 application/vnd.orders+json']);
  assert.deepEqual(await diff(before, get(media([custom, number], [plain, text]))), []);
  assert.deepEqual(summary(await diff(before, get(media([plain, text])))), ['response-removed high 200 application/vnd.orders+json']);
  assert.deepEqual(await diff(get(media([plain, text])), get(media([custom, number], ['Application/JSON; charset=utf-8', text]))), []);

  const old = post(media([plain, order({})], [custom, order({ id: {} })]));
  assert.deepEqual(summary(await diff(old, post(media([plain, order({})], [custom, order({ id: {} }, ['id'])])))),
    ['request-field-required high body application/vnd.orders+json /id']);
  assert.deepEqual(await diff(old, post(media([custom, order({ id: {} })], [plain, order({})]))), []);

  assert.equal(accepts(get(media([custom, number], [plain, text])), 'a'), true);
});

test('variants with different listed values are compared one by one', async () => {
  const variant = (kind: string, properties: Json = {}, required: string[] = []) =>
    order({ kind: { const: kind }, ...properties }, ['kind', ...required]);
  const post = (...oneOf: Json[]) => spec({ '/orders': { post: { requestBody: jsonBody({ oneOf }), responses: { 201: {} } } } });
  const get = (...oneOf: Json[]) => responding({ oneOf });
  const id = { id: { type: 'string' } };
  const a = variant('a', id), b = variant('b', id);
  const nested = (required: string[]) => variant('a', { data: order({ x: {} }, required) });
  const other = variant('b', { data: order({ y: {} }) });
  const either = order({ kind: { enum: ['a', 'b'] }, ...id }, ['kind']);
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [post(a, b), post(variant('a', id, ['id']), b), ['request-field-required high body /id']],
    [post(a, b), post(b, variant('a', id, ['id'])), ['request-field-required high body /id']],
    [post(a, b), post(variant('a', id, ['id']), variant('b', id, ['id'])), ['request-field-required high body /id']],
    [post(a, b), post(b, a), []],
    [post(a, b), post(a, b, variant('c', id, ['id'])), []],
    [post(a, b), post(either), []],
    [post(either), post(b, variant('a', id, ['id'])), ['request-field-required high body /id']],
    [post(nested([]), other), post(other, nested(['x'])), ['request-field-required high body /data/x']],
    [post(order(id)), post(order(id, ['id']), {}), []],
    [get(a, b), get(b, a), []],
    [get(a, b), get(either), []],
    [get(a, b), get(variant('a'), b), ['response-field-removed high 200 /id']],
    [get(variant('a', id, ['id']), b), get(b, a), ['response-field-optional medium 200 /id']],
    [get(a, b), get(a), ['response-type-narrowed medium 200 /kind']],
    [get(a), get(a, b), ['response-type-widened medium 200 /kind']],
    [get(a, b), get(order(id)), ['response-field-removed high 200 /kind']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('extensions beside statuses are ignored', async () => {
  const get = (schema: Json) => spec({ '/orders': { get: { responses: { 200: jsonBody(schema), 'x-note': 'example' } } } });
  assert.deepEqual(await diff(get({ type: 'number' }), get({ type: 'number' })), []);
  assert.deepEqual(summary(await diff(get({ type: 'number' }), get({ type: 'integer' }))), ['response-type-narrowed medium 200']);
});

test('header names ignore case and other parameter names do not', async () => {
  const get = (position: string, name: string, required = true) =>
    spec({ '/orders': { get: { parameters: [{ in: position, name, required }], responses: {} } } });
  assert.deepEqual(await diff(get('header', 'X-Region'), get('header', 'x-region')), []);
  assert.deepEqual(summary(await diff(get('header', 'x-region', false), get('header', 'X-Region'))),
    ['request-field-required high header parameter X-Region']);
  assert.deepEqual(summary(await diff(get('query', 'Region'), get('query', 'region'))),
    ['request-field-required high query parameter region']);
});

test('a changed default response is flagged beside an extension', async () => {
  const get = (fallback: Json, note: unknown) => spec({ '/orders': { get: { responses: {
    200: jsonBody({ type: 'string' }), default: jsonBody(fallback), 'x-note': note,
  } } } });
  const number = { type: 'number' };
  assert.deepEqual(summary(await diff(get(number, 'example'), get({ type: 'integer' }, 'example'))),
    ['response-type-narrowed medium default']);
  assert.deepEqual(await diff(get(number, jsonBody(number)), get(number, jsonBody({ type: 'string' }))), []);
});

test('variants introduced for a field are compared with the old schema that allowed their values', async () => {
  const variant = (kind: unknown, required: string[] = [], properties: Json = { id: { type: 'string' } }) =>
    order({ kind: { const: kind }, ...properties }, ['kind', ...required]);
  const post = (schema: Json) => spec({ '/orders': { post: { requestBody: jsonBody(schema), responses: { 201: {} } } } });
  const open = (kind: Json, required: string[] = []) => order({ kind, id: { type: 'string' } }, ['kind', ...required]);
  const text = { type: 'string' };
  const both = { oneOf: [variant('a', ['id']), variant('b', ['id'])] };
  const one = { oneOf: [variant('a'), variant('b', ['id'])] };
  const neither = { oneOf: [variant('a'), variant('b')] };
  const newId = ['request-field-required high body /id'];
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [post(open(text)), post(both), newId],
    [post(open(text)), post(one), newId],
    [post(open(text)), post(neither), []],
    [post(open(text, ['id'])), post(both), []],
    [post(open({ anyOf: [{ const: 'a' }, { const: 'b' }] })), post(one), newId],
    // Only the variant that the old schema allowed can break a client.
    [post(open({ anyOf: [{ const: 'a' }, { const: 'c' }] })), post(one), []],
    [post(open({ type: ['integer', 'null'] })), post({ oneOf: [variant('a', ['id']), variant(1), variant(null)] }), []],
    [post(open({ type: ['integer', 'null'] })), post({ oneOf: [variant('a'), variant(1), variant(null, ['id'])] }), newId],
    // An undeclared field can hold any value unless the schema is closed.
    [post(order({ id: text })), post(one), ['request-field-required high body /kind', ...newId]],
    [post({ ...order({ id: text }), additionalProperties: false }), post(one), ['request-field-required high body /kind']],
    [post({ ...order({ id: text }), additionalProperties: false }), post(both), ['request-field-required high body /kind', ...newId]],
    // Without a shared value, the variants are compared as a whole.
    [post(open({ const: 'c' })), post(both), newId],
    // An old alternative for other types says nothing about these values.
    [post({ oneOf: [open({ type: 'integer' }), open(text, ['id'])] }), post(both), []],
    [responding(open(text, ['id'])), responding(one),
      ['response-type-narrowed medium 200 /kind', 'response-field-optional medium 200 /id']],
    [responding(open(text)), responding({ oneOf: [variant('a'), variant('b', [], {})] }),
      ['response-type-narrowed medium 200 /kind', 'response-field-removed high 200 /id']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)).sort(), [...expected].sort(), JSON.stringify([before, after]));
});

test('a draft expects success before a redirect and keeps the schema of that response', () => {
  const text = { type: 'string' }, number = { type: 'number' };
  const cases: [responses: Json, status: number, schema: Json | undefined][] = [
    [{ '2XX': jsonBody(text), 302: {} }, 200, text],
    [{ 200: jsonBody(number), '2XX': jsonBody(text), 302: {} }, 200, number],
    [{ '2XX': jsonBody(text), 201: jsonBody(number) }, 200, text],
    [{ 201: jsonBody(number), 302: {} }, 201, number],
    [{ 302: {}, default: jsonBody(text) }, 302, undefined],
    [{ '3XX': { description: 'Redirect' } }, 300, undefined],
    [{ '3xx': {} }, 300, undefined],
    [{ '3XX': jsonBody(text), 300: jsonBody(number) }, 300, number],
    [{ '3XX': jsonBody(text), 302: jsonBody(number) }, 300, text],
    [{ '3XX': {}, 204: {} }, 204, undefined],
    [{ '3XX': {}, '2XX': jsonBody(text) }, 200, text],
    [{ '3XX': {}, default: jsonBody(text) }, 300, undefined],
    [{ default: jsonBody(text) }, 200, text],
  ];
  for (const [responses, status, schema] of cases) {
    const [{ scenario, assertions }] = load(spec({ '/orders': { get: { responses } } })).drafts;
    assert.equal('status' in scenario.payload && scenario.payload.status, status, JSON.stringify(responses));
    assert.deepEqual(JSON.parse(JSON.stringify(assertions)), schema ? [{ check: 'schema', path: '', schema }] : [], JSON.stringify(responses));
  }
});

const posting = (media: Json) => spec({ '/orders': { post: {
  requestBody: { content: { 'application/json': media } }, responses: { 201: {} },
} } });

test('dictionary values are compared with their location', async () => {
  const text = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' };
  const dictionary = (additionalProperties: unknown, extra: Json = {}) => ({ type: 'object', additionalProperties, ...extra });
  const row = (required: string[] = []) => order({ id: text }, required);
  const send = (schema: unknown) => posting({ schema });
  const narrowed = ['response-type-narrowed medium 200 /*'];
  const newId = ['request-field-required high body /*/id'];
  // The clause beside the dictionary, or the union, must not hide its values.
  const joined = (value: unknown) => ({ allOf: [dictionary(value), order({ total: number })] });
  const union = (value: unknown) => dictionary(value, { oneOf: [order({ a: text }, ['a']), order({ b: text }, ['b'])] });
  const tagged = (first: unknown, second: unknown) => ({ oneOf: [
    dictionary(first, order({ kind: { const: 'a' } }, ['kind'])), dictionary(second, order({ kind: { const: 'b' } }, ['kind'])),
  ] });
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [responding(dictionary(number)), responding(dictionary(integer)), narrowed],
    [responding(dictionary(integer)), responding(dictionary(number)), ['response-type-widened medium 200 /*']],
    [responding(dictionary(number)), responding(dictionary(text)), ['response-type-changed high 200 /*']],
    [responding(dictionary(dictionary(number))), responding(dictionary(dictionary(integer))), ['response-type-narrowed medium 200 /*/*']],
    [responding(joined(number)), responding(joined(integer)), narrowed],
    [responding(union(number)), responding(union(integer)), narrowed],
    [responding(tagged(number, text)), responding(tagged(integer, text)), narrowed],
    [responding(tagged(number, text)), responding(tagged(text, number)), ['response-type-changed high 200 /*']],
    [send(dictionary(row())), send(dictionary(row(['id']))), newId],
    [send(dictionary(row(['id']))), send(dictionary(row())), []],
    [send(dictionary(true)), send(dictionary(row(['id']))), newId],
    [send({ type: 'object' }), send(dictionary(row(['id']))), newId],
    [posting({}), send(dictionary(row(['id']))), newId],
    [send(joined(row())), send(joined(row(['id']))), newId],
    // A closed object had no other fields to break.
    [send(dictionary(false)), send(dictionary(row(['id']))), []],
    [send({ allOf: [dictionary(false), dictionary(row())] }), send(dictionary(row(['id']))), []],
    [send(dictionary(row())), send(dictionary({ ...order({ id: { ...text, readOnly: true } }, ['id']) })), []],
    [responding(dictionary({ ...number, writeOnly: true })), responding(dictionary({ ...integer, writeOnly: true })), []],
    // The wider body is the only change to report.
    [responding(dictionary(number)), responding({}), ['response-type-widened medium 200']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('a comparison of recursive dictionaries ends', async () => {
  const tree = (value: Json) => responding({ $ref: '#/components/schemas/Tree' }, { components: { schemas: {
    Tree: { type: 'object', properties: { value }, additionalProperties: { $ref: '#/components/schemas/Tree' } },
  } } });
  assert.deepEqual(summary(await diff(tree({ type: 'number' }), tree({ type: 'integer' }))), ['response-type-narrowed medium 200 /value']);
});

test('array items are compared with a request that allowed any JSON', async () => {
  const list = (required: string[] = []) => ({ type: 'array', items: order({ id: { type: 'string' } }, required) });
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [{}, { schema: list(['id']) }, ['request-field-required high body /*/id']],
    [{}, { schema: list() }, []],
    [{ schema: true }, { schema: { type: ['array', 'null'], items: list(['id']) } }, ['request-field-required high body /*/*/id']],
    [{ schema: { anyOf: [{}, list(['id'])] } }, { schema: list(['id']) }, ['request-field-required high body /*/id']],
    [{ schema: { type: 'string' } }, { schema: list(['id']) }, []],
    [{ schema: list() }, {}, []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(posting(before), posting(after))), expected, JSON.stringify([before, after]));
});

test('merged numeric limits keep the tightest one with its own exclusive flag', () => {
  const old = (...allOf: Json[]) => ({ ...responding({ allOf: allOf.map(clause => ({ type: 'number', ...clause })) }), openapi: '3.0.3' });
  const cases: [clauses: Json[], expected: Json][] = [
    [[{ minimum: 10 }, { minimum: 0, exclusiveMinimum: true }], { minimum: 10 }],
    [[{ minimum: 10, exclusiveMinimum: true }, { minimum: 0 }], { exclusiveMinimum: 10 }],
    [[{ minimum: 10, exclusiveMinimum: true }, { minimum: 10 }], { exclusiveMinimum: 10 }],
    [[{ minimum: 10, exclusiveMinimum: false }, { minimum: 10, exclusiveMinimum: true }], { exclusiveMinimum: 10 }],
    [[{ minimum: 1 }, { minimum: 2 }], { minimum: 2 }],
    [[{ maximum: 10 }, { maximum: 20, exclusiveMaximum: true }], { maximum: 10 }],
    [[{ maximum: 10, exclusiveMaximum: true }, { maximum: 20 }], { exclusiveMaximum: 10 }],
    [[{ maximum: 10, exclusiveMaximum: true }, { maximum: 10 }], { exclusiveMaximum: 10 }],
    [[{ minimum: 0, exclusiveMinimum: true }, { maximum: 10, exclusiveMaximum: true }], { exclusiveMinimum: 0, exclusiveMaximum: 10 }],
  ];
  for (const [clauses, expected] of cases) {
    for (const document of [old(...clauses), old(...clauses.toReversed())]) {
      const { drafts, warnings } = load(document);
      assert.deepEqual(warnings, [], JSON.stringify(clauses));
      assert.deepEqual(JSON.parse(JSON.stringify(drafts[0].assertions)),
        [{ check: 'schema', path: '', schema: { type: 'number', ...expected } }], JSON.stringify(clauses));
    }
  }
  const lower: Json[] = [{ minimum: 10 }, { minimum: 0, exclusiveMinimum: true }];
  const upper: Json[] = [{ maximum: 10 }, { maximum: 20, exclusiveMaximum: true }];
  for (const document of [old(...lower), old(...lower.toReversed())])
    assert.deepEqual([9, 10, 11].map(value => accepts(document, value)), [false, true, true]);
  for (const document of [old(...upper), old(...upper.toReversed())])
    assert.deepEqual([9, 10, 11].map(value => accepts(document, value)), [true, true, false]);
  // OpenAPI 3.1 writes the exclusive limit as a number.
  const current = responding({ type: 'number', allOf: [{ exclusiveMinimum: 0 }, { minimum: 10 }, { exclusiveMinimum: 5 }] });
  assert.deepEqual(load(current).warnings, []);
  assert.deepEqual([9, 10].map(value => accepts(current, value)), [false, true]);
});

test('a field described only by its dictionary is compared with a schema of its own', async () => {
  const text = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' };
  const dictionary = (additionalProperties: unknown, properties: Json = {}, required: string[] = []) =>
    ({ ...order(properties, required), additionalProperties });
  const row = (required: string[] = []) => order({ id: text }, required);
  const send = (schema: unknown) => posting({ schema });
  const newId = ['request-field-required high body /customer/id'];
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [responding({ type: 'object', additionalProperties: number }),
      responding({ type: 'object', additionalProperties: number, properties: { total: text } }), ['response-type-changed high 200 /total']],
    [responding(dictionary(number)), responding(dictionary(number, { total: integer })), ['response-type-narrowed medium 200 /total']],
    [responding(dictionary(number)), responding(dictionary(number, { total: number })), []],
    [responding(dictionary(number)),
      responding({ oneOf: [dictionary(number), dictionary(false, { total: text })] }),
      // Both alternatives match an empty object, so oneOf refuses it.
      ['response-type-narrowed medium 200', 'response-type-widened medium 200 /total']],
    [send(dictionary(row())), send(dictionary(row(), { customer: row(['id']) })), newId],
    [send(dictionary(row())), send(dictionary(row(), { customer: row() })), []],
    [send(dictionary(row(['id']))), send(dictionary(row(['id']), { customer: row(['id']) })), []],
    [send(dictionary(true)), send(dictionary(true, { customer: row(['id']) })), newId],
    // The new dictionary can also take over a field that had its own schema.
    [send(dictionary(row(['id']), { customer: row() })), send(dictionary(row(['id']))), newId],
    // A required field without a schema of its own is a dictionary value too.
    [responding(dictionary(number, {}, ['total'])), responding(dictionary(number, { total: text }, ['total'])),
      ['response-type-changed high 200 /total']],
    // A closed object never had the field, and an open one says nothing about it.
    [responding(dictionary(false)), responding(dictionary(false, { total: text })), []],
    [send(dictionary(false)), send(dictionary(false, { customer: row(['id']) })), []],
    [send({ type: 'object' }), send(order({ customer: row(['id']) })), []],
    // A pattern may describe the field instead.
    [responding({ ...dictionary(number), patternProperties: { '^t': text } }),
      responding({ ...dictionary(number, { total: text }), patternProperties: { '^t': text } }), []],
    [send(dictionary(row())), send(dictionary(row(), { customer: { ...row(['id']), readOnly: true } })), []],
    [responding(dictionary({ ...number, writeOnly: true })), responding(dictionary({ ...number, writeOnly: true }, { total: text })), []],
    // A hidden field is not a dictionary value.
    [send(dictionary(row(['id']), { customer: row() })), send(dictionary(row(['id']), { customer: { ...row(), readOnly: true } })), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('a required field without a schema of its own is checked as a dictionary value', () => {
  const named = (additionalProperties: unknown) => ({ type: 'object', required: ['name'], additionalProperties });
  const text = named({ type: 'string' }), number = named({ type: 'number' });
  const cases: [schema: Json, accepted: unknown[], rejected: unknown[]][] = [
    [number, [{ name: 7 }, { name: 7, other: 8 }], [{ name: 'a' }, { other: 7 }, {}]],
    [{ oneOf: [text, number] }, [{ name: 7 }, { name: 'a' }], [{ name: true }, {}, { name: 7, other: 'a' }]],
    [named(true), [{ name: 7 }, { name: 'a' }], [{}]],
    [named({ type: 'string', writeOnly: true }), [{}], []],
  ];
  for (const [schema, accepted, rejected] of cases) {
    const document = responding(schema);
    assert.deepEqual(load(document).warnings, [], JSON.stringify(schema));
    for (const body of accepted) assert.equal(accepts(document, body), true, JSON.stringify([schema, body]));
    for (const body of rejected) assert.equal(accepts(document, body), false, JSON.stringify([schema, body]));
  }
  // No body matches the closed alternative, which must not make oneOf refuse the other one.
  assert.equal(accepts(responding({ oneOf: [named(false), number] }), { name: 7 }), true);
});

test('listed values are compared for each type of a union', async () => {
  const text = (...values: string[]) => ({ type: 'string', enum: values });
  const integer = { type: 'integer' }, number = { type: 'number' };
  const narrowed = 'response-type-narrowed medium 200', widened = 'response-type-widened medium 200';
  const cases: [before: unknown[], after: unknown[], expected: string[]][] = [
    [[integer, text('a', 'b')], [integer, text('a')], [narrowed]],
    [[integer, text('a', 'b')], [text('a'), integer], [narrowed]],
    [[integer, text('a')], [integer, text('a', 'b')], [widened]],
    [[integer, text('a')], [integer, text('b')], [narrowed, widened]],
    [[integer, { type: 'string' }], [integer, text('a')], [narrowed]],
    [[integer, text('a', 'b')], [number, text('a')], [narrowed, widened]],
    [[{ type: 'null' }, integer, text('a', 'b')], [{ type: 'null' }, integer, text('a')], [narrowed]],
    [[integer, text('a', 'b')], [integer, text('a'), text('b')], []],
    // An alternative that allows the whole type makes its listed values meaningless.
    [[integer, { enum: [1, 2] }], [integer, { enum: [1] }], []],
    [[number, { enum: [1.5, 2] }], [number], []],
    [[integer, { enum: [1.5, 2.5] }], [integer, { enum: [1.5] }], [narrowed]],
    [[{}, text('a', 'b')], [{}, text('a')], []],
  ];
  for (const [before, after, expected] of cases) {
    const responses = [before, after].map(anyOf => responding({ anyOf }));
    assert.deepEqual(summary(await diff(responses[0], responses[1])), expected, JSON.stringify([before, after]));
  }
  const oneOf = (values: string[]) => responding({ oneOf: [integer, text(...values)] });
  assert.deepEqual([accepts(oneOf(['a', 'b']), 'b'), accepts(oneOf(['a']), 'b')], [true, false]);
  assert.deepEqual(summary(await diff(oneOf(['a', 'b']), oneOf(['a']))), [narrowed]);
});

test('a tag that one variant starts to require is flagged unless another variant takes over its bodies', async () => {
  const text = { type: 'string' }, number = { type: 'number' };
  const variant = (kind: string, properties: Json, required: string[]) => order({ kind: { const: kind }, ...properties }, required);
  const send = (...oneOf: Json[]) => posting({ schema: { oneOf } });
  const get = (...oneOf: Json[]) => responding({ oneOf });
  const a = variant('a', { a: text }, ['a']), b = variant('b', { b: text }, ['b']), c = variant('c', { c: text }, ['c']);
  const tagged = variant('a', { a: text }, ['a', 'kind']);
  const row = (kind: string, id: Json, required: string[] = []) => variant(kind, { id }, ['id', ...required]);
  const nested = (kind: string, name: string, required: string[] = []) =>
    variant(kind, { data: order({ [name]: text }, [name]) }, ['data', ...required]);
  const newKind = ['request-field-required high body /kind'];
  assert.deepEqual([get(a, b), get(tagged, b)].map(document => accepts(document, { a: 'A', b: 'B' })), [false, true]);
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [send(a, b), send(tagged, b), newKind],
    [send(a, b), send(b, tagged), newKind],
    [send(a, b, c), send(tagged, b, c), newKind],
    [send(a, b), send(tagged, variant('b', { b: text }, ['b', 'kind'])), newKind],
    [send(a, b), send(variant('a', { a: text, id: text }, ['a', 'kind', 'id']), b), [...newKind, 'request-field-required high body /id']],
    // The new variants introduce the tag, and each value also needs the field of its own variant.
    [send(order({ a: text }, ['a']), order({ b: text }, ['b'])), send(tagged, b),
      [...newKind, 'request-field-required high body /a', 'request-field-required high body /b']],
    // The other variant refuses these bodies, by type, by a nested field or because it is closed.
    [send(row('a', text), row('b', number)), send(row('a', text, ['kind']), row('b', number)), newKind],
    [send(nested('a', 'x'), nested('b', 'y')), send(nested('a', 'x', ['kind']), nested('b', 'y')), newKind],
    [send(variant('a', { a: text }, []), variant('b', {}, [])),
      send(variant('a', { a: text }, ['kind']), { ...variant('b', {}, []), additionalProperties: false }), newKind],
    // A body with both fields and no tag used to match only one variant.
    [send(tagged, b), send(a, b), newKind],
    [send(tagged, b), send(b, tagged), []],
    [send(a, b), send(b, a), []],
    // Bodies without the tag stay valid through the other variant.
    [send(order({ kind: text })), send(variant('a', {}, ['kind']), variant('b', {}, [])), []],
    [send(row('a', text), row('b', text)), send(row('a', text, ['kind']), row('b', text)), []],
    // A response makes the opposite promise.
    [get(tagged, b), get(a, b), ['response-field-optional medium 200 /kind']],
    // A body with both fields and no tag was refused before, and now one variant allows it.
    [get(a, b), get(tagged, b), ['response-field-optional medium 200 /kind']],
    [get(a, b), get(b, a), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('a comparison of recursive variants with a tag ends', async () => {
  const tree = (required: string[]) => responding({ $ref: '#/components/schemas/Tree' }, { components: { schemas: { Tree: { oneOf: [
    order({ kind: { const: 'a' }, next: { $ref: '#/components/schemas/Tree' } }, required),
    order({ kind: { const: 'b' }, next: { $ref: '#/components/schemas/Tree' }, b: {} }, ['b']),
  ] } } } });
  assert.deepEqual(summary(await diff(tree(['kind']), tree([]))), ['response-field-optional medium 200 /kind']);
});

test('a comparison withholds each address that drafting skips', async () => {
  const get = { get: { responses: { 200: jsonBody({ type: 'number' }) } } };
  const narrowed = { get: { responses: { 200: jsonBody({ type: 'integer' }) } } };
  for (const route of ['/auth/login', '/reset/a', '/users/person@example.test', '/users/person%40example.test', '/a/%74oken', '/a/token:abc', '/a/%']) {
    const before = spec({ [route]: get, '/orders': get });
    assert.deepEqual(load(before).drafts.map(({ scenario }) => scenario.payload.title), ['GET /orders'], route);
    for (const after of [spec({}), spec({ [route]: narrowed, '/orders': narrowed })]) {
      const changes = await diff(before, after);
      assert.deepEqual(changes.map(({ endpoint }) => endpoint), ['GET (address withheld)', 'GET /orders']);
      assert.ok(!JSON.stringify(changes).includes(route));
    }
  }
  // A method that drafting does not support says nothing about the address.
  const trace = await diff(spec({ '/orders': { trace: get.get } }), spec({}));
  assert.deepEqual(trace.map(({ endpoint }) => endpoint), ['TRACE /orders']);
});

test('a comparison refuses a location that drafting would not keep', async () => {
  for (const name of ['person@example.test', '4111 1111 1111 1111', 'token: abc']) {
    const before = responding(order({ [name]: {} }));
    assert.deepEqual(load(before).drafts[0].assertions, []);
    const post = (parameters: Json[]) => spec({ '/orders': { post: { parameters, responses: {} } } });
    const pairs = [
      [before, responding(order({}))],
      [responding(order({ data: order({ [name]: {} }) })), responding(order({ data: order({}) }))],
      [post([]), post([{ name, in: 'query', required: true }])],
    ];
    for (const [old, current] of pairs)
      await assert.rejects(diff(old, current), (error: Error) => /possible secret/.test(error.message) && !error.message.includes(name));
  }
  // An ordinary field name can mention a credential, and drafting keeps it.
  assert.deepEqual(summary(await diff(responding(order({ password: {} })), responding(order({})))), ['response-field-removed high 200 /password']);
});

test('a tag stays optional only when another variant accepts every body without it', async () => {
  const text = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' };
  const row = (kind: string, id: Json, required: string[] = [], extra: Json = {}) =>
    order({ kind: { const: kind }, id, ...extra }, ['id', ...required]);
  const union = (keyword: string) => (...schemas: Json[]) => ({ [keyword]: schemas });
  const [oneOf, anyOf] = [union('oneOf'), union('anyOf')];
  const newKind = ['request-field-required high body /kind'];
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [oneOf(row('a', number), row('b', integer)), oneOf(row('a', number, ['kind']), row('b', integer)), newKind],
    [oneOf(row('a', number), row('b', integer)), oneOf(row('b', integer), row('a', number, ['kind'])), newKind],
    [anyOf(row('a', number), row('b', integer)), anyOf(row('a', number, ['kind']), row('b', integer)), newKind],
    // The other variant accepts every number.
    [oneOf(row('a', number), row('b', number)), oneOf(row('a', number, ['kind']), row('b', number)), []],
    [oneOf(row('a', integer), row('b', number)), oneOf(row('a', integer, ['kind']), row('b', number)), []],
    [oneOf(row('a', { enum: [1, 2] }), row('b', integer)), oneOf(row('a', { enum: [1, 2] }, ['kind']), row('b', integer)), []],
    // It accepts only some types, values, lengths, items or nested fields of the old one.
    [oneOf(row('a', { type: ['string', 'null'] }), row('b', text)), oneOf(row('a', { type: ['string', 'null'] }, ['kind']), row('b', text)), newKind],
    [oneOf(row('a', text), row('b', { enum: ['x'] })), oneOf(row('a', text, ['kind']), row('b', { enum: ['x'] })), newKind],
    [oneOf(row('a', text), row('b', { ...text, minLength: 2 })), oneOf(row('a', text, ['kind']), row('b', { ...text, minLength: 2 })), newKind],
    [oneOf(row('a', { type: 'array', items: number }), row('b', { type: 'array', items: integer })),
      oneOf(row('a', { type: 'array', items: number }, ['kind']), row('b', { type: 'array', items: integer })), newKind],
    [oneOf(row('a', order({ x: number })), row('b', order({ x: integer }))),
      oneOf(row('a', order({ x: number }), ['kind']), row('b', order({ x: integer }))), newKind],
    // The old variant allowed any value for a field that only the other one describes.
    [oneOf(row('a', number), row('b', number, [], { note: text })), oneOf(row('a', number, ['kind']), row('b', number, [], { note: text })), newKind],
    // With oneOf, a body that both variants accept now needs the tag to choose one.
    [oneOf(row('a', number), row('b', number, ['kind'])), oneOf(row('a', number), row('b', number)), newKind],
    [anyOf(row('a', number), row('b', number)), oneOf(row('a', number), row('b', number)), newKind],
    [oneOf(row('a', number), row('b', number, ['kind'])), anyOf(row('a', number), row('b', number)), []],
    // The variant that accepted bodies without the tag is gone.
    [oneOf(row('a', number), row('b', integer, ['kind'])), oneOf(row('c', integer), row('b', integer, ['kind'])), newKind],
  ];
  for (const [before, after, expected] of cases) {
    assert.deepEqual(summary(await diff(posting({ schema: before }), posting({ schema: after }))), expected, JSON.stringify([before, after]));
    assert.deepEqual(await diff(posting({ schema: after }), posting({ schema: after })), [], JSON.stringify(after));
  }
  const [before, after] = [[], ['kind']].map(required => responding(oneOf(row('a', number, required), row('b', integer))));
  assert.deepEqual([before, after].map(document => accepts(document, { id: 1.5 })), [true, false]);
  // A response makes the opposite promise.
  assert.deepEqual(summary(await diff(after, before)), ['response-field-optional medium 200 /kind']);
});

test('a body that several alternatives of oneOf allow is compared as refused', async () => {
  const text = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' };
  const narrowed = ['response-type-narrowed medium 200'], widened = ['response-type-widened medium 200'];
  const a = order({ a: text }, ['a']), b = order({ b: text }, ['b']);
  const variant = (kind: string) => order({ kind: { const: kind } }, ['kind']);
  const cases: [before: unknown, after: unknown, expected: string[]][] = [
    [number, { oneOf: [number, integer] }, narrowed],
    [number, { oneOf: [integer, number] }, narrowed],
    [number, { anyOf: [number, integer] }, []],
    [{ oneOf: [number, integer] }, number, widened],
    [{ anyOf: [number, integer] }, { oneOf: [number, integer] }, narrowed],
    [{ oneOf: [number, integer] }, { anyOf: [number, integer] }, widened],
    [{ oneOf: [number, integer] }, { oneOf: [integer, number] }, []],
    // Another alternative outside the exclusive union still allows the value.
    [number, { anyOf: [{ oneOf: [number, integer] }, number] }, []],
    [{ anyOf: [{ oneOf: [number, integer] }, number] }, { oneOf: [number, integer] }, narrowed],
    // Alternatives without a common value refuse nothing.
    [{ anyOf: [text, number] }, { oneOf: [text, number] }, []],
    [{ enum: ['x', 'y'] }, { oneOf: [{ const: 'x' }, { const: 'y' }] }, []],
    [number, { oneOf: [{ ...number, maximum: 0 }, { ...number, exclusiveMinimum: 0 }] }, []],
    [{ anyOf: [variant('a'), variant('b')] }, { oneOf: [variant('a'), variant('b')] }, []],
    [{ anyOf: [{ ...text, format: 'date' }, { ...text, format: 'uuid' }] }, { oneOf: [{ ...text, format: 'date' }, { ...text, format: 'uuid' }] }, []],
    // The old schema never allowed the shared value.
    [text, { oneOf: [text, number, integer] }, widened],
    [{ anyOf: [a, b] }, { oneOf: [a, b] }, narrowed],
    [{ oneOf: [a, b] }, { oneOf: [b, a] }, []],
    [{ oneOf: [a, b] }, { oneOf: [order({ a: text, c: text }, ['a']), b] }, []],
    [{ enum: ['x', 'y'] }, { oneOf: [{ enum: ['x', 'y'] }, { const: 'x' }] }, narrowed],
    [order({ id: number }), order({ id: { oneOf: [number, integer] } }), ['response-type-narrowed medium 200 /id']],
    [{ type: 'array', items: number }, { type: 'array', items: { oneOf: [number, integer] } }, ['response-type-narrowed medium 200 /*']],
    [number, { allOf: [number, { oneOf: [number, integer] }] }, narrowed],
  ];
  for (const [before, after, expected] of cases) {
    assert.deepEqual(summary(await diff(responding(before), responding(after))), expected, JSON.stringify([before, after]));
    for (const same of [before, after]) assert.deepEqual(await diff(responding(same), responding(same)), [], JSON.stringify(same));
  }
  const exclusive = responding({ oneOf: [number, integer] });
  assert.deepEqual([1, 1.5].map(value => accepts(exclusive, value)), [false, true]);
  // An unchanged union that repeats an alternative is not a change, even inside another one.
  const repeated = responding({ oneOf: [number, { oneOf: [number, integer, integer] }] });
  assert.deepEqual(await diff(repeated, repeated), []);
});

test('a field that one variant without a tag newly requires is flagged', async () => {
  const text = { type: 'string' }, number = { type: 'number' };
  const a = order({ a: text }, ['a']), b = order({ b: text }, ['b']);
  const send = (schema: Json) => posting({ schema });
  const needs = (...names: string[]) => names.map(name => `request-field-required high body /${name}`);
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [send({ oneOf: [a, b] }), send({ oneOf: [a, order({ b: text, c: text }, ['b', 'c'])] }), needs('c')],
    [send({ oneOf: [a, b] }), send({ oneOf: [order({ b: text, c: text }, ['b', 'c']), a] }), needs('c')],
    [send({ oneOf: [order({ id: number }), order({ id: text })] }),
      send({ oneOf: [order({ id: number, x: text }, ['x']), order({ id: text })] }), needs('x')],
    [send(order({ a: text, b: text })), send({ anyOf: [a, b] }), needs('a', 'b')],
    // A closed object never had the fields that are now required.
    [send({ ...order({}), additionalProperties: false }), send({ anyOf: [a, b] }), needs('a', 'b')],
    [send({ oneOf: [a, b] }), send({ oneOf: [a, order({ b: text, c: text }, ['b'])] }), []],
    [send({ oneOf: [a, b] }), send({ oneOf: [b, a] }), []],
    [send({ oneOf: [a, b] }), send({ oneOf: [a, b, order({ c: text }, ['c'])] }), []],
    [responding({ oneOf: [a, order({ b: text, c: text }, ['b', 'c'])] }), responding({ oneOf: [a, order({ b: text, c: text }, ['b'])] }),
      ['response-field-optional medium 200 /c']],
    [responding({ oneOf: [a, b] }), responding({ oneOf: [a, order({ b: text, c: text }, ['b', 'c'])] }), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));
});

test('a comparison of large and recursive unions ends', async () => {
  const kinds = Array.from({ length: 60 }, (_, index) => `kind${index}`);
  const tree = (id: Json) => {
    const schemas = Object.fromEntries(kinds.map(kind =>
      [kind, order({ kind: { const: kind }, id, next: { $ref: '#/components/schemas/Any' } }, ['kind'])]));
    const Any = { oneOf: kinds.map(kind => ({ $ref: `#/components/schemas/${kind}` })) };
    return responding({ $ref: '#/components/schemas/Any' }, { components: { schemas: { ...schemas, Any } } });
  };
  assert.deepEqual(await diff(tree({ type: 'number' }), tree({ type: 'number' })), []);
  assert.deepEqual(summary(await diff(tree({ type: 'number' }), tree({ type: 'integer' }))), ['response-type-narrowed medium 200 /id']);
  // Comparing every pair of a very long union stops with an error instead of an incomplete list.
  const long = (keyword: string) =>
    responding({ [keyword]: Array.from({ length: 1_500 }, (_, index) => ({ type: 'integer', minimum: index, maximum: index })) });
  assert.deepEqual(await diff(long('oneOf'), long('oneOf')), []);
  await assert.rejects(diff(long('anyOf'), long('oneOf')), /too large/);
});

test('open variants that require different fields still overlap', async () => {
  const text = { type: 'string' };
  const open = (kind: string, name: string) => order({ kind: { const: kind }, [name]: text }, [name]);
  const closed = (kind: string, name: string) => ({ ...open(kind, name), additionalProperties: false });
  const newKind = ['request-field-required high body /kind'];
  const [a, b] = [open('a', 'a'), open('b', 'b')];
  const cases: [first: Json, second: Json, expected: string[]][] = [
    [a, b, newKind],
    [b, a, newKind],
    [closed('a', 'a'), closed('b', 'b'), []],
    // One closed variant is enough to refuse a body with both fields.
    [closed('a', 'a'), b, []],
  ];
  for (const [first, second, expected] of cases) {
    const [any, one] = ['anyOf', 'oneOf'].map(keyword => ({ [keyword]: [first, second] }));
    assert.deepEqual(summary(await diff(posting({ schema: any }), posting({ schema: one }))), expected, JSON.stringify([first, second]));
    assert.deepEqual(await diff(posting({ schema: one }), posting({ schema: any })), []);
    const both = { a: 'A', b: 'B' };
    const isOpen = expected.length > 0;
    assert.deepEqual([any, one].map(schema => accepts(responding(schema), both)), [first, second].includes(b) ? [true, !isOpen] : [false, false]);
    if (isOpen) assert.equal(accepts(responding(one), { ...both, kind: 'a' }), true);
  }
});

test('a change inside one of several disjoint variants is not hidden by the others', async () => {
  const text = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' }, flag = { type: 'boolean' };
  const row = (id: Json, x: Json = number, required: string[] = []) => order({ id, data: order({ x }, required) }, ['id', 'data']);
  const flat = (id: Json, x: Json) => order({ id, x }, ['id', 'x']);
  const newX = ['request-field-required high body /data/x'];
  const narrowed = ['response-type-narrowed medium 200 /data/x'];
  const changed = 'response-type-changed high 200 /x';
  const old = [row(number), row(text)];
  for (const keyword of ['oneOf', 'anyOf']) {
    const send = (...arms: Json[]) => posting({ schema: { [keyword]: arms } });
    const get = (...arms: Json[]) => responding({ [keyword]: arms });
    const cases: [before: Json, after: Json, expected: string[]][] = [
      [send(...old), send(row(number, number, ['x']), row(text)), newX],
      [send(...old), send(row(text), row(number, number, ['x'])), newX],
      [send(...old), send(row(text), row(number)), []],
      [send(...old, row(flag)), send(row(flag), row(text), row(number, number, ['x'])), newX],
      [get(...old), get(row(number, integer), row(text)), narrowed],
      [get(...old), get(row(text), row(number, integer)), narrowed],
      [get(...old), get(row(text), row(number)), []],
      [get(row(number, integer), row(text)), get(...old), ['response-type-widened medium 200 /data/x']],
      // Another alternative for null can move between the variants.
      [get({ ...row(number), type: ['object', 'null'] }, row(text)), get(row(number), { ...row(text), type: ['object', 'null'] }), []],
      // A closed variant refuses the field of the other one.
      [send({ ...order({ a: text, data: order({ x: text }) }, ['a']), additionalProperties: false },
        { ...order({ b: text, data: order({ x: text }) }, ['b']), additionalProperties: false }),
      send({ ...order({ a: text, data: order({ x: text }, ['x']) }, ['a']), additionalProperties: false },
        { ...order({ b: text, data: order({ x: text }) }, ['b']), additionalProperties: false }), newX],
      // A field can leave one variant only.
      [get(flat(number, text), flat(text, text)), get(order({ id: number }, ['id']), flat(text, text)),
        ['response-field-optional medium 200 /x', 'response-field-removed high 200 /x']],
      // No old variant shares a body with a new one here, but the field that told them apart still does.
      [get(flat(number, number), flat(text, text)), get(flat(number, text), flat(text, number)), [changed]],
      [get(flat(number, number), flat(text, text)), get(flat(text, number), flat(number, text)), [changed]],
      [get(flat(number, number), flat(text, { type: ['number', 'string'] })),
        get(flat(number, text), flat(text, { type: ['number', 'string'] })), [changed]],
    ];
    for (const [before, after, expected] of cases)
      assert.deepEqual(summary(await diff(before, after)), expected, JSON.stringify([before, after]));

    const strict = get(row(number, number, ['x']), row(text)), whole = get(row(number, integer), row(text));
    assert.deepEqual([get(...old), strict].map(document => accepts(document, { id: 1, data: {} })), [true, false]);
    assert.deepEqual([get(...old), whole].map(document => accepts(document, { id: 1, data: { x: 1.5 } })), [true, false]);
  }
});

test('the work of a proof is indexed or counted', async () => {
  const empty = new Specification(JSON.stringify(spec({})));
  const at = (schema: unknown) => ({ spec: empty, schema });
  const size = 2_000;
  const names = Array.from({ length: size }, (_, index) => `field${index}`);

  // Each listed object is read a fixed number of times, not once for every value on the other side.
  let reads = 0;
  const listed = (offset: number) => ({ enum: names.map((_, index) => ({ get id() { reads++; return index + offset; } })) });
  assert.equal(new Coverage('readOnly').covers(at(listed(0)), at({ enum: listed(0).enum.toReversed() })), true);
  assert.equal(new Coverage('readOnly').disjoint(at(listed(0)), at(listed(size))), true);
  assert.ok(reads < size * 40, `${reads} reads`);
  // The order of the names inside a listed object does not matter, but its values and the order of a list do.
  const covers = (first: unknown, second: unknown) => new Coverage('readOnly').covers(at({ enum: [first] }), at({ enum: [second, 0] }));
  assert.equal(covers({ a: 1, b: [1, '2'] }, { b: [1, '2'], a: 1 }), true);
  for (const other of [{ a: 1, b: ['2', 1] }, { a: 1, b: [1, 2] }, { a: 1 }, [1, [1, '2']], '{"a":1,"b":[1,"2"]}'])
    assert.equal(covers({ a: 1, b: [1, '2'] }, other), false, JSON.stringify(other));
  assert.equal(covers([], {}), false);

  // Each of these proofs fails only at the last name, so a budget that counted proofs alone would allow far too many.
  const keywords = Object.fromEntries(names.map(name => [name, 1]));
  const wideCases: [label: string, first: Json, second: Json][] = [
    ['required fields', { required: names }, { required: [...names, 'missing'] }],
    ['unknown keywords', { type: 'string', ...keywords }, { type: 'string', ...keywords, missing: 1 }],
  ];
  for (const [label, first, second] of wideCases) {
    const coverage = new Coverage('readOnly');
    let proofs = 0;
    assert.throws(() => {
      for (; proofs < 10_000; proofs++) assert.equal(coverage.covers(at(first), at(second), { absent: `other${proofs}` }), false);
    }, /too large/, label);
    assert.ok(proofs <= 8_000_000 / size, `${label}: ${proofs}`);
  }

  // The same limit reaches a comparison, whose alternatives share the fields beside them.
  const shared = (keyword: string) => posting({ schema: {
    ...order(Object.fromEntries(names.map(name => [name, {}])), names),
    [keyword]: Array.from({ length: 300 }, (_, index) => order({ [`own${index}`]: {} }, [`own${index}`])),
  } });
  await assert.rejects(diff(shared('anyOf'), shared('oneOf')), /too large/);
});

/** Compare a document with itself, and count the characters written as text on the way. */
async function measure(document: Json) {
  const source = JSON.stringify(document);
  const { stringify } = JSON;
  const { toString } = Array.prototype;
  let written = 0;
  const count = (text: string) => {
    written += text?.length ?? 0;
    return text;
  };
  JSON.stringify = (value: unknown) => count(stringify(value));
  // An array that is used as a name becomes text without JSON.
  Array.prototype.toString = function (this: unknown[]) { return count(toString.call(this)); };
  try {
    const found = await diffOpenApiContracts(source, source).then(summary, (error: Error) => error.message);
    return { found, written };
  } finally {
    JSON.stringify = stringify;
    Array.prototype.toString = toString;
  }
}

test('what a comparison keeps of each schema is shared or counted first', async context => {
  const range = <Item>(length: number, item: (index: number) => Item) => Array.from({ length }, (_, index) => item(index));
  const shared = { $ref: '#/components/schemas/Shared' };
  // Many alternatives that lead to one schema, so a small file describes far more than it holds.
  const union = (count: number, arm: (index: number) => Json, Shared: Json) =>
    responding({ anyOf: range(count, arm) }, { components: { schemas: { Shared } } });
  const kinds = (count: number, values: unknown[]) =>
    union(count, index => order({ kind: shared, [`own${index}`]: {} }), { enum: values });
  const names = (count: number) => range(count, index => `v${index}`);
  const deep = (depth: number, count: number) => responding({ $ref: '#/components/schemas/s0' }, { components: { schemas: {
    ...Object.fromEntries(range(depth, index => [`s${index}`, { anyOf: [{ $ref: `#/components/schemas/s${index + 1}` }, { const: index }] }])),
    [`s${depth}`]: { anyOf: range(count, minimum => ({ type: 'integer', minimum })) },
  } } });

  const size = 100_000;
  const text = 'x'.repeat(size);
  const tooLarge = 'The specification is too large when its references are followed.';
  const cases: [label: string, document: Json, expected: string | string[]][] = [
    // Each case that is refused has a small one of the same form that is compared.
    ['few listed values', kinds(30, names(200)), []],
    ['many listed values', kinds(1_500, names(4_000)), tooLarge],
    ['a small nested union', deep(20, 100), []],
    ['a large nested union', deep(150, 40_000), tooLarge],
    // Long text is written a fixed number of times, however many alternatives list, merge, require or compare it.
    ['long listed text', kinds(300, [text]), []],
    ['long merged text', union(300, minimum => ({ allOf: [shared, { enum: ['b', 'c'] }], minimum }), { enum: [text, 'b'] }), []],
    ['a long required name', union(300, minProperties => ({ allOf: [shared], minProperties }), { required: [[text]] }), []],
    ['long tags', responding(order(Object.fromEntries(range(100, index => [`p${index}`, { anyOf: [
      order({ [`tag${index}`]: shared }), order({ [`tag${index}`]: { const: 1 } }),
    ] }]))), { components: { schemas: { Shared: { enum: [text] } } } }), []],
  ];
  for (const [label, document, expected] of cases) {
    await context.test(label, async () => {
      const { found, written } = await measure(document);
      assert.deepEqual(found, expected);
      assert.ok(written < size * 20, `${written} characters`);
    });
  }
  // A change is still found among shared values.
  assert.deepEqual(summary(await diff(kinds(30, names(200)), kinds(30, names(201)))), ['response-type-widened medium 200 /kind']);
});

const tooLarge = 'The specification is too large when its references are followed.';
const many = <Item>(length: number, item: (index: number) => Item) => Array.from({ length }, (_, index) => item(index));
const fields = (count: number, schema: unknown = {}) => Object.fromEntries(many(count, index => [`f${index}`, schema]));
const component = (name: string) => ({ $ref: `#/components/${name}` });
// Many paths that lead to the same operation, so a small file describes far more than it holds.
const sharing = (count: number, operation: Json, components: Json = {}, extra: Json = {}) => spec(
  Object.fromEntries(many(count, index => [`/r${index}`, component('item')])), { components: { item: { get: operation }, ...components }, ...extra });
const answering = (schema: unknown) => ({ responses: { 200: jsonBody(schema) } });

/** Run an import or comparison, and count the characters that it writes as JSON on the way. */
async function outcome(run: () => unknown) {
  const { stringify } = JSON;
  let written = 0;
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    const text = stringify(...args);
    written += text?.length ?? 0;
    return text;
  }) as typeof stringify;
  try {
    const result = await run();
    return { result, written };
  } catch (error) {
    return { result: (error as Error).message, written };
  } finally {
    JSON.stringify = stringify;
  }
}

test('merging the members of a schema is counted each time', async context => {
  // The list repeats one member, so visiting each member once does not limit it.
  const members = (wrappers: number, length: number) => responding(
    { anyOf: many(wrappers, minimum => ({ allOf: [component('schemas/Shared')], minimum })) },
    { components: { schemas: { Shared: { allOf: many(length, () => true) } } } });
  // The values that an earlier member lists are read again for each later one.
  const values = (later: number, length: number) =>
    responding({ allOf: [{ enum: many(length, () => 1) }, ...many(later, minimum => ({ enum: [1], minimum }))] });
  const versions = (count: number) => ({
    ...responding({ allOf: many(count, minimum => ({ $ref: '#/components/schemas/Shared', minimum })) }, { components: { schemas: { Shared: {} } } }),
    openapi: ['3.1', ...many(100_000, () => 1)],
  });
  const cases: [label: string, small: Json, large: Json | undefined][] = [
    ['repeated members', members(10, 1_000), members(200, 100_000)],
    ['listed values', values(10, 1_000), values(1_000, 100_000)],
    // This value is read once, however many references depend on it.
    ['a malformed version', versions(500), undefined],
  ];
  for (const [label, small, large] of cases) {
    await context.test(label, async () => {
      assert.equal(load(small).drafts.length, 1);
      assert.deepEqual(await diff(small, small), []);
      if (!large) return;
      assert.throws(() => load(large), { message: tooLarge });
      await assert.rejects(diff(large, large), { message: tooLarge });
    });
  }
});

test('an import counts the text of its drafts before it writes them', async context => {
  const long = 'x'.repeat(100_000);
  const address = (uses: number, value: unknown) =>
    ({ servers: [{ url: `http://127.0.0.1/${'{v}'.repeat(uses)}`, variables: { v: { default: value } } }] });
  const shared = (count: number, schema: unknown) => sharing(count, answering(component('schemas/Shared')), { schemas: { Shared: schema } });
  const parameters = (count: number) => sharing(count, {
    ...answering({}), parameters: many(count, index => ({ in: 'query', name: `p${index}` })),
  });
  const media = (count: number) => sharing(count, { responses: { 200: component('body') } }, {
    body: { content: Object.fromEntries(many(count, index => [`application/json;v=${index}`, {}])) },
  });
  const statuses = (count: number) => sharing(count, { responses: { 200: {}, ...Object.fromEntries(many(count, index => [`x-${index}`, 1])) } });
  const cases: [label: string, small: Json, large: Json][] = [
    ['address variables', sharing(5, answering({}), {}, address(3, 'v')), sharing(5, answering({}), {}, address(100_000, long))],
    ['a malformed variable', sharing(5, answering({}), {}, address(1, [1])), sharing(5, answering({}), {}, address(1_000, many(100_000, () => 1)))],
    ['a long address', sharing(5, answering({}), {}, address(1, 'v')), sharing(5_000, answering({}), {}, address(1, long))],
    ['field names', shared(5, { properties: { [long]: {} } }), shared(1_000, { properties: { [long]: {} } })],
    ['required names', shared(5, { required: ['a', 'b'] }), shared(5_000, { required: Object.keys(fields(5_000)) })],
    ['hidden fields', shared(5, { properties: fields(100, { writeOnly: true }) }), shared(5_000, { properties: fields(5_000, { writeOnly: true }) })],
    ['listed values', shared(5, { enum: [1, 2] }), shared(5_000, { enum: many(5_000, index => index) })],
    ['listed text', shared(5, { enum: [long] }), shared(1_000, { enum: [long] })],
    ['keywords', shared(5, { type: 'string', 'x-a': 1 }),
      shared(5_000, { type: 'string', ...Object.fromEntries(many(5_000, index => [`x-${index}`, 1])) })],
    ['patterns', shared(5, { type: 'string', pattern: '^\\p{L}+$' }), shared(5_000, { type: 'string', pattern: `[${'\\p{L}'.repeat(100)}]` })],
    ['parameters', parameters(5), parameters(5_000)],
    ['media types', media(5), media(5_000)],
    ['statuses', statuses(5), statuses(5_000)],
  ];
  for (const [label, small, large] of cases) {
    await context.test(label, async () => {
      assert.equal(load(small).drafts.length, 5);
      const source = JSON.stringify(large);
      const { result, written } = await outcome(() => importOpenApi(source));
      assert.equal(result, tooLarge);
      // Each draft is written a few times, and a character counts for a quarter of an item.
      assert.ok(written < 150_000_000, `${written} characters`);
    });
  }
  // A control character takes six characters in JSON, but the text still counts first.
  const { result, written } = await outcome(() => load(shared(1_000, { enum: ['\u0001'.repeat(100_000)] })));
  assert.equal(result, tooLarge);
  assert.ok(written < 600_000_000, `${written} characters`);
});

test('a comparison counts the text of its changes before it writes them', async context => {
  const long = 'x'.repeat(200_000);
  const closed = { type: 'object' };
  const nested = (name: string, count: number) => ({ properties: { [name]: { ...closed, properties: fields(count) } } });
  const emptied = (name: string) => responding({ properties: { [name]: closed } });
  // Versions that repeat after a different number of steps have a separate place for each pair of steps.
  const cycle = (count: number, name: string, own: Json) => responding(component('schemas/s0'), { components: { schemas: Object.fromEntries(
    many(count, index => [`s${index}`, { ...closed, properties: { [name]: component(`schemas/s${(index + 1) % count}`), ...own } }])) } });
  const parameter = (name: string) => ({ parameter: { in: 'query', name, required: true } });
  const needing = (count: number, name: string) => sharing(count, { ...answering({}), parameters: [component('parameter')] }, parameter(name));
  const removing = (route: string, count: number) => spec({ [route]: { get: answering({ ...closed, properties: fields(count) }) } });
  const cases: [label: string, small: [Json, Json], found: number, large: [Json, Json]][] = [
    ['a long name above many fields', [responding(nested('data', 50)), emptied('data')], 50, [responding(nested(long, 5_000)), emptied(long)]],
    ['a long path of names', [cycle(2, 'next', fields(1)), cycle(3, 'next', {})], 6,
      [cycle(100, 'x'.repeat(2_000), fields(1)), cycle(101, 'x'.repeat(2_000), {})]],
    ['a long parameter name', [sharing(5, answering({})), needing(5, 'page')], 5, [sharing(1_000, answering({})), needing(1_000, long)]],
    // A longer address is withheld, so this is close to the longest one that each change repeats.
    ['a long address', [removing('/orders', 5), removing('/orders', 0)], 5, [removing(`/${'x'.repeat(450)}`, 50_000), removing(`/${'x'.repeat(450)}`, 0)]],
  ];
  for (const [label, small, found, large] of cases) {
    await context.test(label, async () => {
      assert.equal((await diff(...small)).length, found);
      const [before, after] = large.map(document => JSON.stringify(document));
      const { result, written } = await outcome(() => diffOpenApiContracts(before, after));
      assert.equal(result, tooLarge);
      assert.ok(written < 100_000_000, `${written} characters`);
    });
  }
});

test('the dependents and servers of each change are counted', async () => {
  let queries = 0;
  const graph = (count: number) => ({ async queryDependents() {
    queries++;
    return many(count, index => ({ kind: 'file' as const, key: `src/${'x'.repeat(100)}${index}.ts`, confidence: 'verified' as const }));
  } });
  const compare = (before: Json, after: Json, count: number) =>
    diffOpenApiContracts(JSON.stringify(before), JSON.stringify(after), graph(count));
  const without = (count: number): [Json, Json] => [responding({ properties: fields(count) }), responding({ type: 'object' })];
  // Every change repeats the whole list when the result is written.
  const changes = await compare(...without(10), 10);
  assert.deepEqual(changes.map(({ dependents }) => dependents.length), many(10, () => 10));
  await assert.rejects(compare(...without(5_000), 1_000), { message: tooLarge });

  const servers = (count: number) => ({ servers: many(count, index => ({ url: `http://127.0.0.1/s${index}` })) });
  const none = spec({ '/other': {} });
  queries = 0;
  assert.equal((await compare(sharing(5, answering({}), {}, servers(3)), none, 1)).length, 5);
  assert.equal(queries, 15);
  queries = 0;
  await assert.rejects(compare(sharing(5_000, answering({}), {}, servers(5_000)), none, 1), { message: tooLarge });
  assert.ok(queries < 100_000, `${queries} queries`);
});

test('many types in one union are compared without going through every pair', async () => {
  const types = (count: number, prefix: string) => responding({ anyOf: many(count, index => ({ type: `${prefix}${index}` })) });
  const { includes } = Array.prototype;
  let compared = 0;
  Array.prototype.includes = function (this: unknown[], ...args: Parameters<typeof includes>) {
    compared += this.length;
    return includes.apply(this, args);
  };
  try {
    assert.deepEqual(summary(await diff(types(3_000, 'a'), types(3_000, 'b'))), ['response-type-changed high 200']);
  } finally {
    Array.prototype.includes = includes;
  }
  assert.ok(compared < 1_000_000, `${compared} items`);
});

test('YAML that the parser would expand or compare without end is refused or read in order', () => {
  const head = 'openapi: 3.1.0\npaths: { /a: { get: { responses: { 200: {} } } } }\n';
  const yaml = (rest: string, start = '') => () => importOpenApi(start + head + rest).drafts.length;
  const lines = (count: number, line: (index: number) => string) => many(count, line).join('\n');
  const merges = (size: number, uses: number) =>
    `base: &base\n${lines(size, index => ` k${index}: 1`)}\n${lines(uses, index => `m${index}:\n  <<: *base`)}`;
  const version11 = '%YAML 1.1\n---\n';
  const invalid = /not valid JSON or YAML/;

  // The parser compared every pair of names, which would take minutes here.
  assert.equal(yaml(lines(50_000, index => `k${index}: 1`))(), 1);
  assert.throws(yaml('a: 1\nb: 2\na: 3'), invalid);
  assert.throws(yaml('x: { a: 1, "a": 2 }'), invalid);
  assert.equal(yaml('x: { 1: a, "2": b }')(), 1);

  assert.equal(yaml(`x:\n${lines(500, index => `- &a${index} 1\n- *a${index}`)}`)(), 1);
  assert.throws(yaml(`x:\n${lines(30_000, index => `- &a${index} 1\n- *a${index}`)}`), { message: tooLarge });
  assert.equal(yaml(merges(100, 50), version11)(), 1);
  assert.throws(yaml(merges(50_000, 90), version11), { message: tooLarge });
  assert.equal(yaml(`x: !!omap\n${lines(20_000, index => `- k${index}: 1`)}`, version11)(), 1);

  // One line can hold many names, but not many levels.
  assert.equal(yaml(`x: { ${many(1_000, index => `"k${index}": 1`).join(', ')} }`)(), 1);
  for (const indicator of ['- ', '? ', '[', '{ a: ']) assert.throws(yaml(`x:\n  ${indicator.repeat(300)}`), /nested too deeply/, indicator);
  assert.throws(yaml(`x: [${']'.repeat(100_000)}`), invalid);
  assert.throws(yaml(`? [${'x'.repeat(1_000)}]\n: 1`), invalid);
});

test('long chains of references and unions end', async () => {
  const chain = (length: number, link: (ref: Json) => Json) => {
    const schemas = Object.fromEntries(Array.from({ length }, (_, index) =>
      [`s${index}`, link({ $ref: `#/components/schemas/s${index + 1}` })]));
    return (last: Json) => responding({ $ref: '#/components/schemas/s0' }, { components: { schemas: { ...schemas, [`s${length}`]: last } } });
  };
  const aliases = chain(500, ref => ref);
  assert.deepEqual(summary(await diff(aliases({ type: 'number' }), aliases({ type: 'integer' }))), ['response-type-narrowed medium 200']);
  const unions = chain(5_000, ref => ({ anyOf: [ref, { type: 'string' }] }));
  await assert.rejects(diff(unions({ type: 'number' }), unions({ type: 'integer' })), /nested too deeply/);
  // A union that only leads back to itself says nothing about a value.
  const loop = (values: string[]) => responding({ anyOf: [{ enum: values }, { $ref: '#/components/schemas/Loop' }] },
    { components: { schemas: { Loop: { oneOf: [{ $ref: '#/components/schemas/Loop' }] } } } });
  assert.deepEqual(summary(await diff(loop(['a', 'b']), loop(['a']))), ['response-type-narrowed medium 200']);
});

/** Check that a small input is still handled, and that a large one of the same form is refused as a whole. */
async function refusesOnlyLarge(run: (source: string) => unknown, small: string, large: string) {
  assert.notEqual((await outcome(() => run(small))).result, tooLarge);
  const { result, written } = await outcome(() => run(large));
  assert.equal(result, tooLarge);
  return written;
}

test('each pass over the members of a schema is counted', async () => {
  // The shared member is copied and read again for every wrapper.
  const wrappers = (count: number, keywords: number) => JSON.stringify(responding(
    { anyOf: many(count, minLength => ({ allOf: [component('schemas/Shared')], minLength })) },
    { components: { schemas: { Shared: { type: 'string', ...Object.fromEntries(many(keywords, index => [`x-${index}`, 1])) } } } }));
  assert.equal(importOpenApi(wrappers(18, 100)).drafts[0].assertions.length, 1);
  await refusesOnlyLarge(importOpenApi, wrappers(18, 100), wrappers(18, 100_000));
});

test('an equality check counts both values before it compares them', async () => {
  // The first value of each pair is small, and the second is a long one that every pair shares.
  const pairs = (count: number, size: number) => JSON.stringify(responding(
    { anyOf: many(count, minLength => ({ allOf: [{ if: { a: 1 } }, component('schemas/Shared')], minLength })) },
    { components: { schemas: { Shared: { type: 'string', if: fields(size) } } } }));
  assert.equal(importOpenApi(pairs(5, 10)).warnings.length, 1);
  await refusesOnlyLarge(importOpenApi, pairs(5, 10), pairs(200, 100_000));
});

test('a proof writes each text once or counts it', async context => {
  await context.test('a malformed format', async () => {
    // Every pair of alternatives compares the same long list.
    const apart = (keyword: string) => responding(
      { [keyword]: many(30, length => ({ allOf: [component('schemas/Shared')], minLength: length, maxLength: length })) },
      { components: { schemas: { Shared: { type: 'string', format: many(20_000, () => 1) } } } });
    const { toString } = Array.prototype;
    let converted = 0;
    Array.prototype.toString = function (this: unknown[]) {
      const text = toString.call(this);
      converted += text.length;
      return text;
    };
    try {
      assert.deepEqual(await diff(apart('anyOf'), apart('oneOf')), []);
    } finally {
      Array.prototype.toString = toString;
    }
    assert.ok(converted < 200_000, `${converted} characters`);
  });
  await context.test('a malformed type', async () => {
    const empty = new Specification(JSON.stringify(spec({})));
    const type = ['string', 'x'.repeat(40_000)];
    const at = (maxLength: number) => ({ spec: empty, schema: { type, maxLength } });
    const coverage = new Coverage('readOnly');
    const { result, written } = await outcome(() => many(200, index => coverage.covers(at(index), at(index + 200))));
    assert.deepEqual(result, many(200, () => true));
    assert.ok(written < 200_000, `${written} characters`);
  });
  await context.test('the names in merged maps', async () => {
    // Every map repeats the long name, although the file holds it once.
    const merged = (count: number, length: number) => `%YAML 1.1
---
x-base: &base
  ? ${'x'.repeat(length)}
  : 1
openapi: 3.1.0
paths: { /a: { get: { responses: { 200: { content: { application/json: { schema: {
  oneOf: [${many(count, index => `{ type: string, then: [{ <<: *base, k: ${index} }] }`).join(', ')}] } } } } } } } }
`;
    const run = (source: string) => diffOpenApiContracts(source, source.replace('oneOf: [', 'oneOf: [{ type: integer }, '));
    assert.deepEqual(summary(await run(merged(5, 10))), ['response-type-widened medium 200']);
    const written = await refusesOnlyLarge(run, merged(5, 10), merged(60, 1_500_000));
    assert.ok(written < 150_000_000, `${written} characters`);
  });
});

test('an address is counted as a whole before its variables are written', async () => {
  const address = (uses: number, length: number) => JSON.stringify(spec({ '/a': { get: answering({}) } }, {
    servers: [{ url: `http://127.0.0.1/${'{v}'.repeat(uses)}`, variables: { v: { default: 'x'.repeat(length) } } }],
  }));
  const { replace } = String.prototype;
  let longest = 0;
  String.prototype.replace = function (this: string, ...args: unknown[]) {
    const text = Reflect.apply(replace, this, args) as string;
    longest = Math.max(longest, text.length);
    return text;
  } as typeof replace;
  try {
    assert.deepEqual(importOpenApi(address(3, 2)).drafts.map(({ scenario }) => scenario.payload), [
      { title: 'GET /a', url: 'http://127.0.0.1/xxxxxx/a', method: 'GET', status: 200 },
    ]);
    await refusesOnlyLarge(importOpenApi, address(3, 2), address(150, 100_000));
    assert.ok(longest < 2_100_000, `${longest} characters`);
  } finally {
    String.prototype.replace = replace;
  }
});

test('a draft counts its text as JSON writes it', async context => {
  // Each of these characters takes six in JSON.
  const long = '\u0001'.repeat(100_000);
  const cases: [label: string, schema: (text: string) => Json][] = [
    ['a listed value', text => ({ enum: [text] })],
    ['a field name', text => ({ properties: { [text]: {} } })],
    ['a required name', text => ({ type: 'object', required: [text] })],
    ['a pattern', text => ({ type: 'string', pattern: text })],
  ];
  for (const [label, schema] of cases) {
    await context.test(label, async () => {
      const shared = (count: number, text: string) =>
        JSON.stringify(sharing(count, answering(component('schemas/Shared')), { schemas: { Shared: schema(text) } }));
      const { drafts } = importOpenApi(shared(5, 'a\u0001'));
      assert.deepEqual(drafts.map(({ assertions }) => assertions.length), many(5, () => 1));
      const written = await refusesOnlyLarge(importOpenApi, shared(5, 'a\u0001'), shared(1_000, long));
      assert.ok(written < 130_000_000, `${written} characters`);
    });
  }
});

test('a required name without a schema of its own is counted for both places that repeat it', () => {
  // Counting the name once would leave these drafts just under the limit.
  const requiring = (count: number) =>
    load(sharing(count, answering(component('schemas/Shared')), { schemas: { Shared: { type: 'object', required: ['x'.repeat(80_000)] } } }));
  const [{ assertions }] = requiring(1).drafts;
  assert.ok(JSON.stringify(assertions).length > 160_000);
  assert.throws(() => requiring(210), { message: tooLarge });
});

test('an expanded address is measured in bytes, and a long one refuses the whole import', () => {
  const expanding = (value: string) => load(spec({
    '/a': { get: { ...answering({}), servers: [{ url: 'http://127.0.0.1/{v}{v}', variables: { v: { default: value } } }] } },
    '/b': { get: answering({}) },
  }));
  assert.equal(expanding('\u6587').drafts.length, 2);
  // Each character takes three bytes, so this is over 2 MiB with fewer than a million characters.
  assert.throws(() => expanding('\u6587'.repeat(400_000)), { message: tooLarge });
});

test('every path that reports a change counts the whole location first', async context => {
  const long = 'x'.repeat(100_000);
  const media = (count: number, name: string, schema: unknown = {}) => sharing(count, { responses: { 200: { content: {
    'application/json': { schema: {} }, [`application/json;v=${name}`]: { schema },
  } } } });
  const statuses = (count: number, status: string) => sharing(count, { responses: { 200: {}, [status]: {} } });
  const cases: [label: string, build: (count: number, name: string) => Json, after: (count: number, name: string) => Json, counts: [number, string]][] = [
    ['a removed status', statuses, count => sharing(count, { responses: { 200: {} } }), [1_000, `2${long}`]],
    ['a removed media type', media, count => sharing(count, answering({})), [400, long]],
    ['a changed media type', (count, name) => media(count, name, { type: 'string' }), (count, name) => media(count, name, { type: 'number' }), [400, long]],
    // Each part of a location is screened on its own.
    ['a status with many parts', statuses, count => sharing(count, { responses: { 200: {} } }), [30, `2 ${'/a'.repeat(50_000)}`]],
  ];
  for (const [label, build, after, [count, name]] of cases) {
    await context.test(label, async () => {
      assert.equal((await diff(build(5, '2a'), after(5, '2a'))).length, 5);
      const { result } = await outcome(() => diff(build(count, name), after(count, name)));
      assert.equal(Array.isArray(result) ? result.length : result, tooLarge);
    });
  }
});

test('YAML aliases are counted by what the parser goes through for each', async context => {
  const head = 'openapi: 3.1.0\npaths: { /a: { get: { responses: { 200: {} } } } }\nx:\n';
  const lines = (count: number, line: (index: number) => string) => many(count, line).join('\n');
  const cases: [label: string, build: (size: number) => string, small: number, large: number][] = [
    // The parser looks through every anchor, even when they all have one name.
    ['repeated anchor names', size => `${head}${lines(size * 100, () => '- &a 1')}\n${lines(size, () => '- &a 1\n- *a')}`, 5, 1_000],
    // It reads the whole file for each alias inside a part that another alias uses.
    ['aliases inside an anchored part', size => `${head}${lines(90, index => `- &a${index} 1`)}\n- &list [${many(90, index => `*a${index}`)}]\n- *list\n${lines(size, () => '- 1')}`, 500, 300_000],
    // A part without a value of its own is read again for each use.
    ['a part that holds only aliases', size => `${head}- &a []\n- &list [${many(size, () => '*a')}]\n${lines(size, () => '- *list')}`, 20, 400],
    // A merged map resolves its aliases again for each use.
    ['aliases inside a merged map',
      size => `%YAML 1.1\n---\n${head}${lines(size * 220, index => `- &a${index} 1`)}\n- &base\n${
        lines(300, index => `  k${index}: *a${size * 220 - 1 - index}`)}\n${lines(size, () => '- <<: *base')}`, 2, 45],
  ];
  for (const [label, build, small, large] of cases) {
    await context.test(label, async () => {
      assert.equal(importOpenApi(build(small)).drafts.length, 1);
      await refusesOnlyLarge(importOpenApi, build(small), build(large));
    });
  }
});

test('a graph query stops as soon as it reads too much', async t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const { graph } = store;
  const fact = { source: 'openapi-limit-test', version: 1 };
  const files = many(100, index => ({ kind: 'file' as const, key: `src/${'x'.repeat(1_000)}${index}.ts` }));
  const endpoints = many(12, index => ({ kind: 'api_endpoint' as const, key: `GET /v1/r${index}` }));
  await graph.upsertNodes([...files, ...endpoints].map(entity => ({ ...entity, ...fact })));
  // Few files, but every one of them uses all the others.
  await graph.upsertEdges([...files, ...endpoints].flatMap(to => (to.kind === 'file' ? files : [files[0]])
    .map(from => ({ from, to, confidence: 'verified' as const, ...fact }))));
  const compare = (count: number) =>
    diffOpenApiContracts(JSON.stringify(sharing(count, answering({}))), JSON.stringify(spec({ '/other': {} })), graph);
  assert.deepEqual((await compare(2)).map(({ dependents }) => dependents.length), [100, 100]);
  await assert.rejects(compare(12), { message: tooLarge });

  let reads = 0;
  const stop = new Error('stop');
  await assert.rejects(graph.queryDependents(endpoints[0], () => { if (++reads === 10) throw stop; }), stop);
  assert.equal(reads, 10);
  // A stopped query leaves nothing behind for the next one.
  assert.equal((await graph.queryDependents(endpoints[0])).length, 100);
});

test('the graph store keeps nothing of a query that has ended', async t => {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  const { graph } = store;
  const fact = { source: 'openapi-memory-test', version: 1 };
  const [from, to] = [{ kind: 'file', key: 'src/client.ts' }, { kind: 'api_endpoint', key: 'GET /orders' }] as const;
  await graph.upsertNodes([from, to].map(entity => ({ ...entity, ...fact })));
  await graph.upsertEdges([{ from, to, confidence: 'verified', ...fact }]);
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  const query = async (fails: boolean) => {
    const specification = { reads: 0 };
    const found = graph.queryDependents(to, () => {
      specification.reads++;
      if (fails) throw Object.assign(new Error('stop'), { specification });
    });
    if (fails) await assert.rejects(found, /stop/);
    else assert.equal((await found).length, 1);
    assert.equal(specification.reads, 1);
    return new WeakRef(specification);
  };
  for (const fails of [false, true]) {
    const specification = await query(fails);
    // A weak reference holds its target until the current task ends.
    await setImmediate();
    collect();
    assert.equal(specification.deref(), undefined, fails ? 'after an error' : 'after a result');
  }
});

test('a field changed to false is compared as one that is gone', async () => {
  const text = { type: 'string' };
  const removed = ['response-field-removed high 200 /name'];
  const cases: [before: unknown, after: unknown, expected: string[]][] = [
    [order({ name: text }), order({ name: false }), removed],
    [order({ name: {} }), order({ name: { not: {} } }), removed],
    [order({ name: {} }, ['name']), order({ name: false }, ['name']), removed],
    [order({ name: false }, ['name']), order({ name: false }, ['name']), []],
    // The other alternative still describes the field.
    [order({ name: text }), { anyOf: [order({ id: text, name: text }, ['id']), order({ name: false })] }, []],
    [order({ name: false }), order({ name: false }), []],
    [order({ name: false }), order({}), []],
    [order({ name: false }), order({ name: text }), []],
    // Nothing is allowed where false stands for a whole value, so that is no widening either.
    [text, false, ['response-type-changed high 200']],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(responding(before), responding(after))), expected, JSON.stringify([before, after]));
  // A request has to include this field and cannot, which still breaks a consumer.
  assert.deepEqual(summary(await diff(posting({ schema: order({}) }), posting({ schema: order({ name: false }, ['name']) }))),
    ['request-field-required high body /name']);
});

test('a request object is open whether or not it says so', async () => {
  const send = (schema: unknown) => posting({ schema });
  const customer = (required: string[]) => ({ customer: order({ id: { type: 'string' } }, required) });
  const nested = (value: Json) => order({ buyer: value });
  for (const open of [{ type: 'object' }, order({}), { type: 'object', additionalProperties: true }, { type: 'object', additionalProperties: {} }]) {
    const cases: [after: Json, expected: string[]][] = [
      [{ ...order(customer(['id'])), additionalProperties: true }, ['request-field-required high body /customer/id']],
      [{ ...order(customer(['id'])), additionalProperties: false }, ['request-field-required high body /customer/id']],
      [{ ...order(customer([])), additionalProperties: true }, []],
      // Naming a new field in an object that does not describe its other fields is an ordinary addition.
      [order(customer(['id'])), []],
      [open, []],
    ];
    for (const [after, expected] of cases) {
      assert.deepEqual(summary(await diff(send(open), send(after))), expected, JSON.stringify([open, after]));
      assert.deepEqual(summary(await diff(send(nested(open)), send(nested(after)))),
        expected.map(change => change.replace('/customer', '/buyer/customer')), JSON.stringify([open, after]));
    }
  }
});

test('a response that only one version names is validated too', async () => {
  const get = (responses: Json) => spec({ '/orders': { get: { responses: { 200: jsonBody({}), ...responses } } } });
  for (const [before, after] of [[get({}), get({ 404: null })], [get({ 404: null }), get({})]])
    await assert.rejects(diff(before, after), /not a valid OpenAPI/, JSON.stringify([before, after]));
  assert.deepEqual(await diff(get({}), get({ 404: {} })), []);
  assert.deepEqual(await diff(get({}), get({ 'x-note': null })), []);
  // The other version may not have the operation at all.
  const adding = (responses: Json) => spec({ ...get({}).paths, '/items': { get: { responses } } });
  await assert.rejects(diff(get({}), adding({ 200: null })), /not a valid OpenAPI/);
  await assert.rejects(diff(adding({ 200: null }), get({})), /not a valid OpenAPI/);
  assert.deepEqual(await diff(get({}), adding({ 200: {}, 'x-note': null })), []);
  assert.deepEqual(summary(await diff(adding({ 200: {} }), get({}))), ['endpoint-removed high']);
});

test('closing a typed dictionary narrows a response', async () => {
  const text = { type: 'string' };
  const dictionary = (additionalProperties: unknown, properties: Json = {}) => ({ ...order(properties), additionalProperties });
  const narrowed = ['response-type-narrowed medium 200 /*'];
  const cases: [before: unknown, after: unknown, expected: string[]][] = [
    [dictionary(text), dictionary(false), narrowed],
    [dictionary(text), dictionary({ not: {} }), narrowed],
    [dictionary(text), dictionary(false, { name: text }), narrowed],
    [{ allOf: [dictionary(text), order({})] }, { allOf: [dictionary(false), order({})] }, narrowed],
    [order({ names: dictionary(text) }), order({ names: dictionary(false) }), ['response-type-narrowed medium 200 /names/*']],
    // An open object promised nothing about its other fields.
    [dictionary(true), dictionary(false), []],
    [order({ name: text }), dictionary(false, { name: text }), []],
    [dictionary(false), dictionary(false), []],
    [dictionary(text), dictionary(text, { name: text }), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(responding(before), responding(after))), expected, JSON.stringify([before, after]));
});

test('a named field also follows the dictionary of another allOf clause', async () => {
  const number = { type: 'number' }, integer = { type: 'integer' }, text = { type: 'string' };
  const row = (required: string[] = []) => order({ id: text }, required);
  const clauses = (property: unknown, dictionary: Json) => ({ allOf: [order({ total: property }), { type: 'object', ...dictionary }] });
  const cases: [before: Json, after: Json, expected: string[]][] = [
    [responding(order({ total: number })), responding(clauses(number, { additionalProperties: integer })),
      ['response-type-narrowed medium 200 /total']],
    [responding(clauses(number, { additionalProperties: number })), responding(clauses(number, { additionalProperties: integer })),
      // The dictionary already had a limit, so its own change covers the field.
      ['response-type-narrowed medium 200 /*']],
    [responding(clauses(number, { additionalProperties: true })), responding(clauses(number, { additionalProperties: integer })),
      ['response-type-narrowed medium 200 /total']],
    [responding(clauses(number, { additionalProperties: integer })),
      responding(clauses(number, { properties: { total: true }, additionalProperties: integer })), ['response-type-widened medium 200 /total']],
    [responding(clauses(number, { additionalProperties: true })), responding(clauses(number, { additionalProperties: false })),
      ['response-field-removed high 200 /total']],
    [posting({ schema: order({ total: row() }) }), posting({ schema: clauses(row(), { additionalProperties: row(['id']) }) }),
      ['request-field-required high body /total/id', 'request-field-required high body /*/id']],
    // The clause leaves alone each field that it names itself, and a pattern may describe the field instead.
    [responding(order({ total: number })), responding(clauses(number, { properties: { total: true }, additionalProperties: true })), []],
    [responding(clauses(number, { properties: { total: true }, additionalProperties: true })),
      responding(clauses(number, { properties: { total: true }, additionalProperties: integer })), []],
    [responding(clauses(number, { additionalProperties: true })),
      responding(clauses(number, { patternProperties: { '^t': number }, additionalProperties: integer })), []],
    [responding(clauses(number, { additionalProperties: true })), responding(clauses(number, { additionalProperties: true })), []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(before, after)).sort(), expected.sort(), JSON.stringify([before, after]));
});

test('a change to a field is left out only when its dictionary has the same change', async () => {
  const number = { type: 'number' }, integer = { type: 'integer' }, text = { type: 'string' };
  const dictionary = (additionalProperties: unknown, properties: Json = {}) => ({ ...order(properties), additionalProperties });
  const total = (property: unknown) => order({ total: property });
  const both = { type: ['number', 'string'] };
  const cases: [before: Json[], after: Json[], expected: string[]][] = [
    // One of two dictionaries starts to limit the field, and the other fields stay the same.
    [[total(number), dictionary(number), dictionary(integer, { total: true })], [total(number), dictionary(number), dictionary(integer)],
      ['response-type-narrowed medium 200 /total']],
    // The dictionary already allowed only integers.
    [[total(number), dictionary(integer)], [total(integer), dictionary(integer)], []],
    [[total(number), dictionary(number)], [total(integer), dictionary(number)], ['response-type-narrowed medium 200 /total']],
    // The field changes in another way than its dictionary, because no number is a text.
    [[total(number), dictionary(both)], [total(number), dictionary(text)], ['response-type-narrowed medium 200 /*', 'response-field-removed high 200 /total']],
    // The field changes on its own as well.
    [[total(number), dictionary(number)], [total(integer), dictionary(integer)],
      ['response-type-narrowed medium 200 /total', 'response-type-narrowed medium 200 /*']],
    // The same holds further inside.
    [[total(order({ id: number })), dictionary(order({ id: number }))], [total(order({ id: number })), dictionary(order({ id: integer }))],
      ['response-type-narrowed medium 200 /*/id']],
    [[total(order({ id: number })), dictionary(order({}))], [total(order({ id: number })), dictionary(order({ name: text }))], []],
  ];
  for (const [before, after, expected] of cases)
    assert.deepEqual(summary(await diff(responding({ allOf: before }), responding({ allOf: after }))).sort(), expected.sort(), JSON.stringify([before, after]));
  const send = (required: string[]) => posting({ schema: { allOf: [total(order({})), dictionary(order({ id: text }, required))] } });
  assert.deepEqual(summary(await diff(send([]), send(['id']))), ['request-field-required high body /*/id']);
});

test('the order of keys in a listed object means nothing', async () => {
  const row = { type: 'object' };
  const listing = (...values: unknown[]) => responding({ ...row, enum: values });
  const first = { a: 1, b: { c: [{ d: 1, e: 2 }], f: 3 } };
  const second = { b: { f: 3, c: [{ e: 2, d: 1 }] }, a: 1 };
  assert.deepEqual(await diff(listing(first), listing(second)), []);
  assert.deepEqual(await diff(listing(first, { a: 2 }), listing({ a: 2 }, second)), []);
  assert.deepEqual(summary(await diff(listing(first), listing({ ...second, a: 2 }))),
    ['response-type-narrowed medium 200', 'response-type-widened medium 200']);
  assert.deepEqual(summary(await diff(listing({ a: [1, 2] }), listing({ a: [2, 1] }))),
    ['response-type-narrowed medium 200', 'response-type-widened medium 200']);
  // Such a value can also tell variants apart.
  const variants = (one: unknown, two: unknown, total: string) => responding({ oneOf: [
    order({ kind: { enum: [one] }, total: { type: total } }, ['kind']), order({ kind: { enum: [two] }, name: {} }, ['kind']),
  ] });
  assert.deepEqual(await diff(variants(first, { z: 1 }, 'number'), variants(second, { z: 1 }, 'number')), []);
  assert.deepEqual(summary(await diff(variants(first, { z: 1 }, 'number'), variants(second, { z: 1 }, 'integer'))),
    ['response-type-narrowed medium 200 /total']);
});

test('YAML names that become the same text are refused', () => {
  const read = (rest: string, start = '') => () =>
    importOpenApi(`${start}openapi: 3.1.0\npaths: { /a: { get: { responses: { 200: {} } } } }\n${rest}`).drafts.length;
  const invalid = /not valid JSON or YAML/;
  for (const names of ['1: a, "1": b', 'true: a, "true": b', '0x10: a, "16": b', 'null: a, "": b', '&n one: a, *n : b', '&n 1: a, x: { *n : b, "1": c }'])
    assert.throws(read(`x: { ${names} }`), invalid, names);
  for (const names of ['1: a, "01": b', 'true: a, "True": b', 'null: a, "null": b', '&n one: a, two: *n', '&n 1: a, x: { *n : b }'])
    assert.equal(read(`x: { ${names} }`)(), 1, names);
  // A field written beside a merged one replaces it.
  assert.equal(read('x: { <<: { 1: a }, "1": b }', '%YAML 1.1\n---\n')(), 1);
  assert.throws(() => importOpenApi('openapi: 3.1.0\npaths: { /a: { get: { responses: { 200: {}, "200": {} } } } }'), invalid);
  // The parser would name a field after the alias itself when it stands for a date or bytes.
  const version11 = '%YAML 1.1\n---\n';
  for (const value of ['2020-01-01', '!!binary YQ==']) {
    assert.throws(read(`x: &n ${value}\ny: { *n : a, "*n": b }`, version11), invalid, value);
    assert.equal(read(`x: &n ${value}\ny: { a: *n, "*n": b }`, version11)(), 1, value);
    assert.equal(read(`x: { ${value} : a, other: b }`, version11)(), 1, value);
  }
  assert.equal(read('x: &n one\ny: { *n : a, "*n": b }', version11)(), 1);
});

test('an ordered YAML map is read as a map', () => {
  const head = 'openapi: 3.1.0\n';
  const paths = 'paths: { /a: { get: { responses: { 200: {} } } } }\n';
  const ordered = '\npaths: !!omap\n- /b: { get: { responses: { 200: {} } } }\n- /a: { get: { responses: { 200: {} } } }\n';
  for (const start of ['', '%YAML 1.1\n---\n']) {
    const read = (rest: string) => importOpenApi(start + head + rest);
    assert.deepEqual(read(ordered).drafts.map(({ scenario }) => scenario.payload.title), ['GET /b', 'GET /a']);
    // A list of servers is not a map, whatever its items look like.
    assert.throws(() => read(`${paths}servers: !!omap\n- url: http://127.0.0.1:4000`), /not a valid OpenAPI/);
    assert.equal(read(`${paths}servers:\n- url: http://127.0.0.1:4000`).warnings.length, 0);
    assert.equal(read(`${paths}x: !!omap []`).drafts.length, 1);
    for (const items of ['[a: 1, a: 2]', '[1: a, "1": b]', '[a]', '[{ a: 1, b: 2 }]'])
      assert.throws(() => read(`${paths}x: !!omap ${items}`), /not valid JSON or YAML/, items);
  }
});

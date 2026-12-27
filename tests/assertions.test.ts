import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { evaluateAssertions } from '../src/assertions.js';

const payload = {
  status: 200,
  latency: { p95: 240 },
  message: 'Order 7 saved',
  orders: [{ id: 1, state: 'open' }, { id: 2, state: 'closed' }],
  'a/b~c': null,
};

function run(assertion: unknown, input: unknown = payload) {
  const [result] = evaluateAssertions(input, [assertion]);
  return result;
}

test('every check passes with an empty diff when the payload satisfies it', () => {
  const assertions = [
    { check: 'equals', path: '/orders/0', value: { state: 'open', id: 1 } },
    { check: 'equals', path: '/a~1b~0c', value: null },
    { check: 'schema', path: '', schema: { type: 'object', properties: { status: { type: 'integer' } }, required: ['status'] } },
    { check: 'threshold', path: '/latency/p95', op: '<=', value: 240 },
    { check: 'matches', path: '/message', pattern: '^order \\d+', flags: 'i' },
    { check: 'oneOf', path: '/status', values: [200, 201] },
  ];
  assert.deepEqual(evaluateAssertions(payload, assertions),
    assertions.map(({ check, path }) => ({ check, path, passed: true, diff: [] })));
});

test('equality reports each difference by its own path', () => {
  assert.deepEqual(run({ check: 'equals', path: '/orders', value: [{ id: 1, state: 'closed' }, { id: 2, total: 5 }] }), {
    check: 'equals', path: '/orders', passed: false, diff: [
      { path: '/orders/0/state', expected: '"closed"', actual: '"open"' },
      { path: '/orders/1/total', expected: '5', actual: 'missing' },
      { path: '/orders/1/state', expected: 'missing', actual: '"closed"' },
    ],
  });
  assert.deepEqual(run({ check: 'equals', path: '/status', value: '200' }).diff,
    [{ path: '/status', expected: '"200"', actual: '200' }]);
  assert.equal(run({ check: 'equals', path: '', value: {} }, []).passed, false);
});

test('thresholds compare numbers only', () => {
  for (const [op, value, passed] of [
    ['<', 240, false], ['<=', 240, true], ['>', 240, false], ['>=', 240, true], ['<', 241, true], ['>', 239, true],
  ]) assert.equal(run({ check: 'threshold', path: '/latency/p95', op, value }).passed, passed);
  assert.deepEqual(run({ check: 'threshold', path: '/latency/p95', op: '<=', value: 200 }).diff,
    [{ path: '/latency/p95', expected: '<= 200', actual: '240' }]);
  for (const p95 of ['100', null, [100]])
    assert.equal(run({ check: 'threshold', path: '/p95', op: '<=', value: 200 }, { p95 }).passed, false);
});

test('regex and set checks explain what they expected', () => {
  assert.deepEqual(run({ check: 'matches', path: '/message', pattern: '^Saved', flags: 'i' }).diff,
    [{ path: '/message', expected: 'match for /^Saved/i', actual: '"Order 7 saved"' }]);
  assert.equal(run({ check: 'matches', path: '/status', pattern: '200' }).passed, false);
  assert.deepEqual(run({ check: 'oneOf', path: '/status', values: [201, '200'] }).diff,
    [{ path: '/status', expected: 'one of [201,"200"]', actual: '200' }]);
});

test('schema checks list each violation, and accept schemas that Zod exports', () => {
  const order = z.strictObject({ id: z.int(), state: z.enum(['open', 'held']), note: z.string().min(2).optional() });
  const result = run({ check: 'schema', path: '/orders', schema: z.toJSONSchema(z.array(order)) });
  assert.equal(result.passed, false);
  assert.deepEqual(result.diff.map(({ path, actual }) => [path, actual]), [['/orders/1/state', '"closed"']]);
  assert.match(result.diff[0].expected, /open.*held/);
  const extra = run({ check: 'schema', path: '/orders/0', schema: z.toJSONSchema(z.strictObject({ id: z.int() })) });
  assert.deepEqual(extra.diff.map(item => item.path), ['/orders/0']);
});

test('a required property must be present even when any value is allowed', () => {
  const schema = { type: 'object', properties: { total: {} }, required: ['total'] };
  assert.equal(run({ check: 'schema', path: '', schema }, {}).passed, false);
  assert.equal(run({ check: 'schema', path: '', schema }, { total: null }).passed, true);
});

test('missing and inherited values fail every check', () => {
  const checks = [
    { check: 'equals', value: null }, { check: 'schema', schema: {} }, { check: 'threshold', op: '>=', value: 0 },
    { check: 'matches', pattern: '' }, { check: 'oneOf', values: [null] },
  ];
  for (const path of ['/absent', '/constructor', '/orders/length', '/orders/2', '/orders/00', '/status/x', '/message/0']) {
    for (const check of checks) {
      const result = run({ ...check, path });
      assert.equal(result.passed, false, path + check.check);
      assert.deepEqual(result.diff.map(({ path, actual }) => ({ path, actual })), [{ path, actual: 'missing' }]);
    }
  }
});

test('diffs stay bounded for large payloads', () => {
  const many = run({ check: 'equals', path: '', value: [] }, Array(500).fill('x'.repeat(5000)));
  assert.equal(many.diff.length, 20);
  assert.ok(many.diff.every(item => item.actual.length <= 200));
});

test('a pathological pattern fails instead of hanging the process', { timeout: 20_000 }, () => {
  const text = 'a'.repeat(60) + '!';
  for (const assertion of [
    { check: 'matches', path: '', pattern: '^(a+)+$' },
    { check: 'schema', path: '', schema: { type: 'string', pattern: '^(a+)+$' } },
  ]) {
    const result = run(assertion, text);
    assert.equal(result.passed, false);
    assert.match(result.diff[0].actual, /timed out/);
  }
});

test('invalid assertions are rejected without echoing them', () => {
  const schema = (value: unknown) => ({ check: 'schema', path: '', schema: value });
  for (const assertion of [
    null, { check: 'synthetic-check', path: '' }, { check: 'equals', path: '' },
    { check: 'equals', path: 'status', value: 1 }, { check: 'equals', path: '/a~2', value: 1 },
    { check: 'equals', path: '', value: 1, extra: 'synthetic-extra' },
    { check: 'threshold', path: '', op: '==', value: 1 }, { check: 'threshold', path: '', op: '<', value: Infinity },
    { check: 'matches', path: '', pattern: '(' }, { check: 'matches', path: '', pattern: 'a', flags: 'g' },
    { check: 'oneOf', path: '', values: [] },
    // Zod would accept these schemas and silently skip the constraint.
    schema({ required: ['synthetic-key'] }), schema({ type: 'object', required: ['synthetic-key'] }),
    schema({ type: 'array', minItems: 2 }), schema({ type: 'string', format: 'synthetic-format' }),
    schema({ type: 'number', minimum: '5' }), schema({ type: 'string', enum: [1] }),
    schema({ type: 'object', properties: { a: { dependentRequired: {} } } }), schema({ const: { a: 1 } }),
    schema({ type: 'string', default: 'x' }), schema({ type: 'string', pattern: '(' }),
    schema({ type: 'object', properties: JSON.parse('{"__proto__":{"type":"string"}}') }),
  ]) assert.throws(() => evaluateAssertions({}, [assertion]), /^Error: Assertions must use a supported check and valid JSON values\.$/);
  assert.throws(() => evaluateAssertions({}, Array(101).fill({ check: 'equals', path: '', value: 1 })), /Assertions must/);
});

test('assertions cannot carry secrets, but may name sensitive fields', () => {
  for (const value of ['Bearer abcdefgh12345678', { note: 'password=hunter2secret' }])
    assert.throws(() => evaluateAssertions({}, [{ check: 'equals', path: '', value }]), /^Error: Assertions contain a possible secret/);
  const literals = [
    { check: 'equals', path: '/password', value: 'synthetic123' },
    { check: 'equals', path: '/api~1key/0', value: 1234 },
    { check: 'equals', path: '', value: { user: { password: { current: 'synthetic123' } } } },
    { check: 'oneOf', path: '', values: [{ apiKey: 'synthetic123' }] },
    { check: 'matches', path: '/token', pattern: '^synthetic123$' },
    { check: 'schema', path: '/session', schema: { const: 'synthetic123' } },
    { check: 'schema', path: '', schema: { type: 'array', items: { anyOf: [
      { type: 'object', properties: { secret: { enum: ['synthetic123'] } } },
    ] } } },
    { check: 'schema', path: '', schema: { type: 'object', properties: { password: { type: 'string', pattern: 'synthetic123' } } } },
  ];
  for (const literal of literals)
    assert.throws(() => evaluateAssertions({}, [literal]), /^Error: Assertions contain a possible secret/, JSON.stringify(literal));

  const named = { password: { type: 'string', minLength: 8 }, token: { type: 'null' } };
  for (const [assertion, input] of [
    [{ check: 'schema', path: '', schema: { type: 'object', properties: named, required: ['token'] } }, { token: null }],
    [{ check: 'equals', path: '/token', value: null }, { token: null }],
    [{ check: 'threshold', path: '/usage/totalTokens', op: '<=', value: 500 }, { usage: { totalTokens: 90 } }],
  ]) assert.deepEqual(run(assertion, input).diff, []);
});

test('schemas see only properties that the payload itself carries', () => {
  const required = { type: 'object', properties: { constructor: {} }, required: ['constructor'] };
  const optional = { type: 'object', properties: { toString: { type: 'string' } } };
  const nest = (schema: unknown) => ({ type: 'array', items: { type: 'object', properties: { nested: schema } } });
  for (const passes of [
    (schema: unknown, value: unknown) => run({ check: 'schema', path: '', schema }, value).passed,
    (schema: unknown, value: unknown) => run({ check: 'schema', path: '', schema: nest(schema) }, [{ nested: value }]).passed,
  ]) {
    assert.equal(passes(required, {}), false);
    assert.equal(passes(required, { constructor: 1 }), true);
    assert.equal(passes(optional, {}), true);
    assert.equal(passes(optional, { toString: 'text' }), true);
    assert.equal(passes(optional, { toString: 1 }), false);
  }
});

test('values that JSON would turn into null are rejected, unlike a real null', () => {
  const isNull = { check: 'equals', path: '/reading', value: null };
  for (const reading of [NaN, Infinity, -Infinity, Object(NaN), [undefined], [() => 1]]) {
    assert.throws(() => evaluateAssertions({ reading }, [isNull]), /^Error: The payload must be JSON data\.$/);
    assert.throws(() => evaluateAssertions({ reading: null }, [{ ...isNull, value: reading }]), /^Error: Assertions must use/);
  }
  assert.equal(run(isNull, { reading: null }).passed, true);
  assert.equal(run(isNull, { reading: undefined }).passed, false);
});

test('schema patterns keep the Unicode meaning that they had in Zod', () => {
  const agrees = (validator: z.ZodType, values: unknown[]) => {
    const schema = z.toJSONSchema(validator);
    for (const value of values)
      assert.equal(run({ check: 'schema', path: '', schema }, value).passed, validator.safeParse(value).success, JSON.stringify(value));
  };
  const letters = z.string().regex(/^\p{L}+$/u);
  assert.equal(letters.safeParse('abc').success, true);
  agrees(letters, ['abc', 'p{L}', 'été', '1']);
  agrees(z.string().regex(/^.$/u), ['a', '\u{1f600}', 'ab']);
  // The pattern has to hold wherever a schema can nest.
  agrees(z.strictObject({ names: z.array(z.union([letters, z.int()])).min(1), note: letters.optional() }),
    [{ names: ['abc', 1] }, { names: ['p{L}'] }, { names: [] }, { names: ['a'], note: 'p{L}' }, { names: ['a'], extra: 1 }, {}]);
  agrees(z.object({ id: z.int() }).catchall(letters), [{ id: 1, name: 'abc' }, { id: 1, name: 'p{L}' }]);
  for (const format of [z.uuid(), z.iso.date(), z.iso.datetime(), z.ipv4()])
    agrees(format, ['2026-01-02', '2026-01-02T03:04:05Z', '127.0.0.1', '6f2b1c9e-4d3a-4f5b-8c7d-9e0f1a2b3c4d', 'x']);
});

test('schemas keep their array, union and property rules', () => {
  const unique = { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 3, uniqueItems: true };
  const either = { oneOf: [{ type: 'number', minimum: 5 }, { type: 'integer' }] };
  const open = { type: 'object', properties: { id: { type: 'integer' } }, additionalProperties: true };
  for (const [schema, value, passed] of [
    [unique, [1, 2], true], [unique, [1, 1], false], [unique, [1], false], [unique, [1, 2, 3, 4], false], [unique, [1, 'a'], false],
    [either, 3, true], [either, 7.5, true], [either, 7, false],
    [{ enum: [1, null, 'a'] }, null, true], [{ enum: [1, null, 'a'] }, 'b', false],
    [open, { other: 1 }, true], [open, { id: 'a' }, false], [{ ...open, additionalProperties: false }, { other: 1 }, false],
  ]) assert.equal(run({ check: 'schema', path: '', schema }, value).passed, passed, JSON.stringify([schema, value]));
});

test('definitions with members that JSON would drop are rejected, unlike an explicit null', () => {
  for (const lost of [undefined, () => 1, Symbol('lost'), new Map([['id', 1]]), new Set([1]), /id/]) {
    assert.throws(() => evaluateAssertions('anything', [{ check: 'schema', path: '', schema: { const: lost } }]), /^Error: Assertions must use/);
    assert.throws(() => evaluateAssertions({}, [{ check: 'equals', path: '', value: { id: lost } }]), /^Error: Assertions must use/);
  }
  assert.throws(() => evaluateAssertions({ reading: new Map([['id', 1]]) }, []), /^Error: The payload must be JSON data\.$/);
  assert.equal(run({ check: 'schema', path: '', schema: { const: null } }, null).passed, true);
  assert.equal(run({ check: 'schema', path: '', schema: { const: null } }, 'anything').passed, false);
  assert.equal(run({ check: 'equals', path: '', value: { id: null } }, { id: null }).passed, true);
  assert.equal(run({ check: 'equals', path: '', value: { id: null } }, {}).passed, false);
});

test('payloads that are not JSON data are rejected', () => {
  const cyclic: any = {};
  cyclic.self = cyclic;
  for (const input of [undefined, cyclic, { count: 1n }])
    assert.throws(() => evaluateAssertions(input, []), /^Error: The payload must be JSON data\.$/);
});

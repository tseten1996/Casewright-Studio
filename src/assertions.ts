import { isDeepStrictEqual } from 'node:util';
import { Script } from 'node:vm';
import { z } from 'zod';
import { checkSecrets } from './blueprint.js';
import { sensitiveSegment } from './sensitive.js';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const maxDiffs = 20;
const maxText = 200;

const bound = z.int().min(0).optional();
const limit = z.number().optional();
const notes = {
  $schema: z.literal('https://json-schema.org/draft/2020-12/schema').optional(),
  title: z.string().optional(), description: z.string().optional(),
};
const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);

function compiles({ pattern, flags }: { pattern?: string; flags?: string }) {
  try {
    new RegExp(pattern ?? '', flags);
    return true;
  } catch {
    return false;
  }
}

function hasType(value: z.infer<typeof primitive>, type?: string) {
  if (!type) return true;
  if (type === 'integer') return Number.isInteger(value);
  return type === (value === null ? 'null' : typeof value);
}

const valueType = z.enum(['string', 'number', 'integer', 'boolean', 'null']).optional();

// Zod ignores JSON Schema keywords that it cannot apply, which would pass a payload unchecked.
// Accept only the forms that it enforces.
const jsonSchema: z.ZodType = z.lazy(() => z.union([
  z.strictObject(notes),
  z.strictObject({ ...notes, type: valueType, const: primitive }).refine(node => hasType(node.const, node.type)),
  z.strictObject({ ...notes, type: valueType, enum: z.array(primitive).min(1) })
    .refine(node => node.enum.every(value => hasType(value, node.type))),
  z.strictObject({ ...notes, anyOf: z.array(jsonSchema).min(1) }),
  z.strictObject({ ...notes, oneOf: z.array(jsonSchema).min(1) }),
  z.strictObject({ ...notes, type: z.enum(['boolean', 'null']) }),
  z.strictObject({
    ...notes, type: z.literal('string'), minLength: bound, maxLength: bound, pattern: z.string().optional(),
    format: z.enum(['email', 'uri', 'uuid', 'date-time', 'date', 'time', 'ipv4', 'ipv6']).optional(),
  }).refine(({ pattern }) => compiles({ pattern, flags: 'u' })),
  z.strictObject({
    ...notes, type: z.enum(['number', 'integer']), minimum: limit, maximum: limit,
    exclusiveMinimum: limit, exclusiveMaximum: limit, multipleOf: z.number().positive().optional(),
  }),
  z.strictObject({
    ...notes, type: z.literal('array'), items: jsonSchema, minItems: bound, maxItems: bound,
    uniqueItems: z.boolean().optional(),
  }),
  z.strictObject({
    ...notes, type: z.literal('object'), properties: z.record(z.string(), jsonSchema).optional(),
    required: z.array(z.string()).optional(), additionalProperties: z.union([z.boolean(), jsonSchema]).optional(),
  }).refine(({ properties = {}, required = [] }) => required.every(key => Object.hasOwn(properties, key))),
]));

// A JSON Pointer (RFC 6901). An empty path means the whole payload.
const path = z.string().max(500).regex(/^(?:\/(?:[^~/]|~[01])*)*$/);
const json = z.custom<Json>(value => value !== undefined);

const assertionSchema = z.discriminatedUnion('check', [
  z.strictObject({ check: z.literal('equals'), path, value: json }),
  z.strictObject({
    check: z.literal('schema'), path,
    schema: z.custom<z.core.JSONSchema.JSONSchema>(value => jsonSchema.safeParse(value).success),
  }),
  z.strictObject({ check: z.literal('threshold'), path, op: z.enum(['<', '<=', '>', '>=']), value: z.number() }),
  z.strictObject({
    check: z.literal('matches'), path, pattern: z.string().max(1000), flags: z.string().regex(/^[imsu]*$/).optional(),
  }).refine(compiles),
  z.strictObject({ check: z.literal('oneOf'), path, values: z.array(json).min(1) }),
]);

export type ScenarioAssertion = z.infer<typeof assertionSchema>;
export type AssertionDiff = { path: string; expected: string; actual: string };
export type AssertionResult = {
  check: ScenarioAssertion['check'];
  path: string;
  passed: boolean;
  // Quotes the payload, so evaluate evidence that has already been scrubbed.
  diff: AssertionDiff[];
};

function survivesJson(value: unknown) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  return Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

// A plain copy, so accessors cannot return different values later. JSON.stringify would drop or replace
// other values without an error, which could remove a constraint or make an invalid reading equal null.
// An undefined payload member is only a missing value.
function copyJson(input: unknown, allowUndefined = false): Json {
  function check(this: unknown, _key: string, value: unknown) {
    if (!survivesJson(value) && !(allowUndefined && value === undefined && !Array.isArray(this)))
      throw new Error('Unsupported value');
    return value;
  }
  return JSON.parse(JSON.stringify(input, check), (key, value) => {
    // Zod drops this key, which would hide a difference.
    if (key === '__proto__') throw new Error('Unsupported key');
    // Zod reads inherited properties, so a missing "constructor" would count as present.
    if (value && typeof value === 'object' && !Array.isArray(value)) Object.setPrototypeOf(value, null);
    return value;
  });
}

function segments(pointer: string) {
  return pointer.split('/').slice(1).map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
}

// Diffs quote expected values, so a sensitive field may only expect null, a boolean or empty text.
function checkLiteral(value: Json, hidden: boolean) {
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) checkLiteral(item, hidden || sensitiveSegment(key));
  } else if (hidden && value !== '' && typeof value !== 'boolean' && value !== null)
    throw new Error('Sensitive literal');
}

// Naming a sensitive property is fine. Stating its value is not.
function checkSchemaLiterals(schema: Json, hidden: boolean) {
  if (schema === null || typeof schema !== 'object') return;
  for (const [keyword, value] of Object.entries(schema)) {
    if (['const', 'enum', 'pattern'].includes(keyword)) checkLiteral(value, hidden);
    else if (keyword === 'properties') {
      for (const [name, property] of Object.entries(value)) checkSchemaLiterals(property, hidden || sensitiveSegment(name));
    } else if (['anyOf', 'oneOf'].includes(keyword)) Object.values(value).forEach(option => checkSchemaLiterals(option, hidden));
    else if (['items', 'additionalProperties'].includes(keyword)) checkSchemaLiterals(value, hidden);
  }
}

function checkLiterals(assertion: ScenarioAssertion) {
  const hidden = segments(assertion.path).some(sensitiveSegment);
  switch (assertion.check) {
    case 'equals': return checkLiteral(assertion.value, hidden);
    case 'oneOf': return checkLiteral(assertion.values, hidden);
    case 'matches': return checkLiteral(assertion.pattern, hidden);
    case 'schema': return checkSchemaLiterals(assertion.schema as Json, hidden);
    // A limit is not a credential, and names such as totalTokens look sensitive.
    case 'threshold':
  }
}

export function validateAssertions(input: unknown): ScenarioAssertion[] {
  let assertions: ScenarioAssertion[];
  try {
    assertions = z.array(assertionSchema).max(100).parse(copyJson(input));
  } catch {
    // Parser messages can quote the input, so do not repeat them.
    throw new Error('Assertions must use a supported check and valid JSON values.');
  }
  try {
    JSON.stringify(assertions, (key, value) => {
      checkSecrets(key);
      if (typeof value === 'string') checkSecrets(value);
      return value;
    });
    assertions.forEach(checkLiterals);
  } catch {
    throw new Error('Assertions contain a possible secret or personal data. Use synthetic values.');
  }
  return assertions;
}

function format(value: Json | undefined) {
  const text = value === undefined ? 'missing' : JSON.stringify(value);
  return text.length > maxText ? text.slice(0, maxText - 1) + '…' : text;
}

function join(base: string, key: PropertyKey) {
  return `${base}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function child(value: Json | undefined, key: string): Json | undefined {
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
  if (Array.isArray(value)) return /^\d+$/.test(key) ? value[Number(key)] : undefined;
  return value[key];
}

function resolve(payload: Json, pointer: string) {
  return segments(pointer).reduce<Json | undefined>(child, payload);
}

function differences(expected: Json | undefined, actual: Json | undefined, at: string, diff: AssertionDiff[] = []) {
  if (diff.length >= maxDiffs || isDeepStrictEqual(expected, actual)) return diff;
  const nested = expected && actual && typeof expected === 'object' && typeof actual === 'object' &&
    Array.isArray(expected) === Array.isArray(actual);
  if (!nested) {
    diff.push({ path: at, expected: format(expected), actual: format(actual) });
    return diff;
  }
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)]))
    differences(child(expected, key), child(actual, key), join(at, key), diff);
  return diff;
}

const script = new Script('check()');

// Patterns are untrusted, and only a vm timeout can interrupt one that backtracks without end.
function withinTimeout<T>(check: () => T): T | undefined {
  try {
    return script.runInNewContext({ check }, { timeout: 1000 });
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return undefined;
    throw error;
  }
}

type JsonSchema = z.core.JSONSchema.JSONSchema;

// z.fromJSONSchema compiles patterns without the Unicode flag, which changes what \p{L} and "." match.
// Build the nodes that can hold a pattern here, and leave the rest to Zod.
function toZod(schema: JsonSchema): z.ZodType {
  const convert = (node: JsonSchema) => z.fromJSONSchema(node, { registry: z.registry() });
  const { pattern, anyOf, oneOf, properties = {}, required = [], additionalProperties = true, ...rest } = schema;
  if (anyOf) return z.union(anyOf.map(toZod));
  if (oneOf) return z.xor(oneOf.map(toZod));
  if (pattern !== undefined) return convert(rest).check(z.regex(new RegExp(pattern, 'u')) as z.core.$ZodCheck<unknown>);
  if (schema.type === 'array')
    return convert({ ...rest, items: {} }).pipe(z.array(toZod(schema.items as JsonSchema)));
  if (schema.type !== 'object') return convert(schema);

  const shape = Object.fromEntries(Object.entries(properties).map(([key, node]) => {
    const property = toZod(node as JsonSchema);
    return [key, required.includes(key) ? property : property.optional()];
  }));
  if (additionalProperties === true) return z.looseObject(shape);
  if (additionalProperties === false) return z.strictObject(shape);
  return z.object(shape).catchall(toZod(additionalProperties));
}

function schemaDiff({ path: at, schema }: Extract<ScenarioAssertion, { check: 'schema' }>, actual: Json) {
  const result = withinTimeout(() => toZod(schema).safeParse(actual));
  if (!result) return [{ path: at, expected: 'schema match', actual: 'timed out' }];
  return (result.error?.issues ?? []).slice(0, maxDiffs).map(issue => ({
    path: issue.path.reduce<string>(join, at),
    expected: issue.message.slice(0, maxText),
    actual: format(issue.path.reduce<Json | undefined>((value, key) => child(value, String(key)), actual)),
  }));
}

function compare(actual: number, op: string, value: number) {
  switch (op) {
    case '<': return actual < value;
    case '<=': return actual <= value;
    case '>': return actual > value;
    default: return actual >= value;
  }
}

function expectation(assertion: ScenarioAssertion) {
  switch (assertion.check) {
    case 'equals': return format(assertion.value);
    case 'schema': return 'schema match';
    case 'threshold': return `${assertion.op} ${assertion.value}`;
    case 'matches': return `match for /${assertion.pattern}/${assertion.flags ?? ''}`;
    case 'oneOf': return `one of ${format(assertion.values)}`;
  }
}

function assertionDiff(assertion: ScenarioAssertion, actual: Json | undefined): AssertionDiff[] {
  const failure = (text = format(actual)) => [{ path: assertion.path, expected: expectation(assertion), actual: text }];
  if (actual === undefined) return failure();
  switch (assertion.check) {
    case 'equals': return differences(assertion.value, actual, assertion.path);
    case 'schema': return schemaDiff(assertion, actual);
    case 'threshold':
      return typeof actual === 'number' && compare(actual, assertion.op, assertion.value) ? [] : failure();
    case 'matches': {
      if (typeof actual !== 'string') return failure();
      const matched = withinTimeout(() => new RegExp(assertion.pattern, assertion.flags).test(actual));
      return matched ? [] : failure(matched === undefined ? 'timed out' : undefined);
    }
    case 'oneOf': return assertion.values.some(value => isDeepStrictEqual(value, actual)) ? [] : failure();
  }
}

export function evaluateAssertions(payload: unknown, assertions: unknown): AssertionResult[] {
  const checked = validateAssertions(assertions);
  let copy: Json;
  try {
    copy = copyJson(payload, true);
  } catch {
    throw new Error('The payload must be JSON data.');
  }
  return checked.map(assertion => {
    const diff = assertionDiff(assertion, resolve(copy, assertion.path));
    return { check: assertion.check, path: assertion.path, passed: diff.length === 0, diff };
  });
}

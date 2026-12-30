// A specification is untrusted data. Nothing here opens a file or a network connection.
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';
import { indexOpenApi } from './graph-indexer.js';
import type { GraphDependent, GraphStore } from './memory-store.js';
import { type Scenario, validateScenario } from './scenario.js';
import { checkSecret } from './sensitive.js';

type Node = Record<string, unknown>;
// One schema with its references followed and its allOf members merged.
// Types and listed values are always arrays here, and an empty one means that no value is allowed.
type Shape = {
  properties: Map<string, unknown>;
  required: Set<string>;
  // The schema of the fields that no member names, or false when they are refused. Undefined when no member limits them.
  others: unknown;
  unions: Node[];
  constraints: Node;
};
type Operation = { method: string; route: string; item: Node; operation: Node };

export type OpenApiDraft = { scenario: Scenario; assertions: ScenarioAssertion[] };
export type OpenApiImport = { drafts: OpenApiDraft[]; warnings: string[] };

// High breaks any consumer that uses the changed part. Medium breaks a consumer that relies on the old guarantee.
const severities = {
  'endpoint-removed': 'high',
  'response-removed': 'high',
  'response-field-removed': 'high',
  'response-type-changed': 'high',
  'request-field-required': 'high',
  'response-field-optional': 'medium',
  'response-type-narrowed': 'medium',
  'response-type-widened': 'medium',
} as const;

export type ContractBreakingChange = {
  kind: keyof typeof severities;
  severity: 'high' | 'medium';
  // The method and path in the old specification. The path is withheld when a draft could not use it.
  endpoint: string;
  // A status, a parameter or "body", then a JSON Pointer in which * stands for any array item or dictionary value.
  location?: string;
  dependents: GraphDependent[];
};

const maxBytes = 2 * 1024 * 1024;
const maxNesting = 200;
// References can expand a small file without end, so count the schemas visited too.
const maxVisits = 200_000;
const maxSchemaDepth = 32;
const maxSchemaSize = 2_000;
const placeholder = 'http://127.0.0.1';

const methods = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'];
const formats = ['email', 'uri', 'uuid', 'date-time', 'date', 'time', 'ipv4', 'ipv6'];
const annotations = new Set([
  'title', 'description', 'default', 'example', 'examples', 'deprecated', 'readOnly', 'writeOnly', 'xml', 'externalDocs',
  'discriminator', 'contentMediaType', 'contentEncoding', 'contentSchema', '$comment', '$schema', '$id', '$anchor', '$defs',
]);
const checked = new Set([
  'type', 'nullable', 'enum', 'items', 'additionalProperties', 'minItems', 'maxItems', 'uniqueItems',
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
]);

// How two values of a limit are merged.
const tightest = new Map([
  ['minimum', Math.max], ['exclusiveMinimum', Math.max], ['maximum', Math.min], ['exclusiveMaximum', Math.min],
]);

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const isAnnotation = (key: string) => annotations.has(key) || key.startsWith('x-');
// These two change which fields a body must have. Other annotations never affect a check.
const isNote = (key: string) => isAnnotation(key) && key !== 'readOnly' && key !== 'writeOnly';
const isPrimitive = (value: unknown) => value === null || typeof value !== 'object';
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const isNumber = (value: unknown): value is number => typeof value === 'number';

function invalid(): never {
  throw new Error('The file is not a valid OpenAPI specification.');
}

// Only a missing section counts as empty. A null one is malformed.
function nodeOf(value: unknown = {}): Node {
  return isNode(value) ? value : invalid();
}

function listOf(value: unknown = []): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

function jsonType(value: unknown) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isInteger(value) ? 'integer' : typeof value;
}

const allowsType = (types: unknown[], type: unknown) => types.includes(type) || (type === 'integer' && types.includes('number'));

function commonTypes(first: unknown[], second: unknown[]) {
  return [...new Set([...first.filter(type => allowsType(second, type)), ...second.filter(type => allowsType(first, type))])];
}

function commonValues(first: unknown[], second: unknown[]) {
  const known = new Set(second.map(value => JSON.stringify(value)));
  return first.filter(value => known.has(JSON.stringify(value)));
}

// OpenAPI 3.0 writes an exclusive limit as a flag that belongs to the limit in the same schema.
function withNumericLimits(schema: Node): Node {
  const limits = { ...schema };
  for (const [limit, exclusive] of [['minimum', 'exclusiveMinimum'], ['maximum', 'exclusiveMaximum']]) {
    const flag = limits[exclusive];
    if (typeof flag !== 'boolean') continue;
    delete limits[exclusive];
    if (!flag || limits[limit] === undefined) continue;
    limits[exclusive] = limits[limit];
    delete limits[limit];
  }
  return limits;
}

/** Leave out the inclusive or exclusive limit that the other one already implies. */
function dropImpliedLimits(constraints: Node) {
  const { minimum, exclusiveMinimum, maximum, exclusiveMaximum } = constraints;
  if (isNumber(minimum) && isNumber(exclusiveMinimum)) delete constraints[exclusiveMinimum >= minimum ? 'minimum' : 'exclusiveMinimum'];
  if (isNumber(maximum) && isNumber(exclusiveMaximum)) delete constraints[exclusiveMaximum <= maximum ? 'maximum' : 'exclusiveMaximum'];
}

function parseDocument(source: string): unknown {
  if (typeof source !== 'string') throw new Error('The specification must be text.');
  if (Buffer.byteLength(source) > maxBytes) throw new Error('The specification is larger than 2 MiB.');
  const text = source.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    // YAML can also start with a brace, so try it next.
  }
  try {
    // Aliases stay within the parser's expansion limit, and warnings would print file contents.
    return parseYaml(text, { logLevel: 'error' });
  } catch {
    // Parser errors quote the file.
    throw new Error('The specification is not valid JSON or YAML.');
  }
}

function checkDocument(document: Node) {
  const seen = new Set<unknown>([document]);
  // A loop instead of recursion, because imported data can nest deeply.
  let level: unknown[] = [document];
  for (let depth = 0; level.length; depth++) {
    if (depth > maxNesting) throw new Error('The specification is nested too deeply.');
    const next: unknown[] = [];
    for (const value of level) {
      if (isNode(value) && typeof value.$ref === 'string' && !value.$ref.startsWith('#'))
        throw new Error('The specification uses an external $ref. Bundle it into one file first.');
      for (const child of Object.values(value)) {
        if (isPrimitive(child) || seen.has(child)) continue;
        seen.add(child);
        next.push(child);
      }
    }
    level = next;
  }
}

class Specification {
  readonly root: Node;
  readonly operations: Operation[];
  readonly #shapes = new Map<unknown, Shape>();
  readonly #ids = new Map<unknown, number>();
  readonly #combined = new Map<string, Node>();
  #visits = 0;

  constructor(source: string) {
    const document = parseDocument(source);
    if (!isNode(document) || !/^3(?:\.|$)/.test(String(document.openapi)))
      throw new Error('Only OpenAPI 3.x specifications are supported.');
    checkDocument(document);
    this.root = document;
    this.operations = Object.entries(nodeOf(document.paths)).filter(([route]) => route.startsWith('/'))
      .flatMap(([route, value]) => {
        const item = this.resolve(value);
        return methods.filter(method => Object.hasOwn(item, method))
          .map(method => ({ method: method.toUpperCase(), route, item, operation: nodeOf(item[method]) }));
      });
  }

  visit() {
    if (++this.#visits > maxVisits) throw new Error('The specification is too large when its references are followed.');
  }

  id(value: unknown): number {
    if (!this.#ids.has(value)) this.#ids.set(value, this.#ids.size);
    return this.#ids.get(value);
  }

  #target(ref: string): unknown {
    let value: unknown = this.root;
    try {
      for (const part of decodeURIComponent(ref.slice(1)).split('/').slice(1)) {
        const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
        value = Object.hasOwn(value as object, key) ? (value as Node)[key] : undefined;
      }
    } catch {
      value = undefined;
    }
    // An anchor such as #Order has no path, so it would otherwise name the whole document.
    if (value === undefined || (ref !== '#' && !ref.startsWith('#/'))) throw new Error('A $ref in the specification cannot be resolved.');
    return value;
  }

  /** Follow references until something else is found. */
  resolve(value: unknown): Node {
    return nodeOf(this.#follow(value, ({ $ref }) => typeof $ref === 'string'));
  }

  #follow(value: unknown, isAlias: (node: Node) => boolean): unknown {
    const seen = new Set<unknown>();
    while (isNode(value) && isAlias(value)) {
      if (seen.has(value)) throw new Error('A $ref in the specification cannot be resolved.');
      seen.add(value);
      value = this.#target(value.$ref as string);
    }
    return value;
  }

  /** Join schemas into one. The same schemas give the same object, so a recursive schema still repeats. */
  combine(keyword: 'allOf' | 'anyOf', schemas: unknown[]): unknown {
    const unique = [...new Set(schemas)];
    if (unique.length === 1) return unique[0];
    const key = [keyword, ...unique.map(schema => this.id(schema))].join();
    if (!this.#combined.has(key)) this.#combined.set(key, { [keyword]: unique });
    return this.#combined.get(key);
  }

  // OpenAPI 3.0 ignores everything beside a reference.
  #isAlias({ $ref, ...rest }: Node) {
    return typeof $ref === 'string' && (/^3(?:\.0|$)/.test(String(this.root.openapi)) || Object.keys(rest).every(isNote));
  }

  /** An object whose field is present with one of these JSON values. */
  tagged(name: string, values: string[]): Node {
    const key = JSON.stringify([name, values]);
    const property = { enum: values.map(value => JSON.parse(value)) };
    if (!this.#combined.has(key)) this.#combined.set(key, { properties: Object.fromEntries([[name, property]]), required: [name] });
    return this.#combined.get(key);
  }

  shape(reference: unknown): Shape {
    const schema = this.#follow(reference, node => this.#isAlias(node));
    const known = this.#shapes.get(schema);
    if (known) return known;
    const members = new Set([schema]);
    const parts: Node[] = [];
    // Members added inside the loop are visited too.
    for (const member of members) {
      this.visit();
      if (member === true) continue;
      const { $ref, allOf, ...rest } = member === false ? { not: {} } : nodeOf(member);
      if (typeof $ref === 'string') {
        members.add(this.#target($ref));
        if (this.#isAlias(member as Node)) continue;
      }
      for (const part of listOf(allOf)) members.add(part);
      if (!Object.keys(rest).every(isNote)) parts.push(rest);
    }
    const shape = this.#merge(parts);
    this.#shapes.set(schema, shape);
    return shape;
  }

  #merge(parts: Node[]): Shape {
    const properties = new Map<string, unknown[]>();
    const required = new Set<string>();
    const items: unknown[] = [];
    const unions: Node[] = [];
    const others: unknown[] = [];
    let types: unknown[] | undefined;
    let values: unknown[] | undefined;
    // Without a prototype, a key such as __proto__ is only a key.
    const constraints: Node = Object.create(null);
    for (const { nullable, ...part } of parts.map(withNumericLimits)) {
      if (part.additionalProperties !== undefined) others.push(part.additionalProperties);
      const extra = nullable === true ? [null] : [];
      if (nullable === true && part.type === undefined) constraints.nullable = true;
      for (const [key, value] of Object.entries(part)) {
        switch (key) {
          case 'properties':
            for (const [name, property] of Object.entries(nodeOf(value))) properties.set(name, [...properties.get(name) ?? [], property]);
            break;
          case 'required':
            for (const name of listOf(value)) required.add(String(name));
            break;
          case 'type': {
            const allowed = [value, ...extra.map(jsonType)].flat();
            // JSON Schema has seven types, and comparing endless lists would be slow.
            if (allowed.length > 8) invalid();
            types = types ? commonTypes(types, allowed) : allowed;
            break;
          }
          case 'enum': case 'const': {
            const allowed = [...key === 'enum' ? listOf(value) : [value], ...extra];
            values = values ? commonValues(values, allowed) : allowed;
            break;
          }
          case 'items': items.push(value); break;
          case 'anyOf': case 'oneOf': unions.push({ [key]: listOf(value) }); break;
          default:
            if (isAnnotation(key)) constraints[key] ||= value;
            else if (tightest.has(key) && isNumber(value) && isNumber(constraints[key]))
              constraints[key] = tightest.get(key)(constraints[key], value);
            else if (constraints[key] === undefined) constraints[key] = value;
            // Keep the first value, which is still true of the merged schema, and mark the other as left out.
            else if (!isDeepStrictEqual(constraints[key], value)) constraints.conflict = true;
        }
      }
    }
    dropImpliedLimits(constraints);
    // This keyword sees only the properties beside it, so merged properties would change its meaning.
    if (parts.length > 1 && (constraints.additionalProperties ?? true) !== true) {
      delete constraints.additionalProperties;
      constraints.conflict = true;
    }
    if (types) constraints.type = types;
    if (values) constraints.enum = types ? values.filter(value => allowsType(types, jsonType(value))) : values;
    if (items.length) constraints.items = this.combine('allOf', items);
    return {
      properties: new Map(Array.from(properties, ([name, schemas]) => [name, this.combine('allOf', schemas)])),
      required, unions, constraints,
      others: others.includes(false) ? false : others.length ? this.combine('allOf', others) : undefined,
    };
  }

  /** The possible alternatives of the first anyOf or oneOf, each including the constraints beside it. */
  alternatives({ properties, required, others: additionalProperties, unions, constraints }: Shape): { keyword: string; schemas: unknown[] } | undefined {
    if (!unions.length) return;
    const [union, ...others] = unions;
    const [[keyword, options]] = Object.entries(union);
    // The whole schema is nullable, not each alternative.
    const { nullable, ...rest } = constraints;
    const beside = properties.size || required.size || others.length || Object.keys(rest).some(key => !isAnnotation(key));
    if (!beside) return { keyword, schemas: listOf(options) };
    const common = {
      ...rest, properties: Object.fromEntries(properties), required: [...required],
      ...(additionalProperties === undefined ? {} : { additionalProperties }),
    };
    const schemas = listOf(options).map(option => this.combine('allOf', [common, option, ...others]));
    return { keyword, schemas: schemas.filter(schema => !isImpossible(this.shape(schema))) };
  }
}

const isImpossible = ({ constraints }: Shape) => [constraints.type, constraints.enum].some(allowed => Array.isArray(allowed) && !allowed.length);

function typesOf({ properties, required, constraints: { type, items, additionalProperties } }: Shape): unknown[] {
  if (type !== undefined) return listOf(type);
  // Authors often leave out the type beside these keywords.
  if (properties.size || required.size || additionalProperties !== undefined) return ['object'];
  return items === undefined ? [] : ['array'];
}

/** Convert a response schema to the subset that assertions enforce. What it leaves out only loosens the check. */
function toAssertionSchema(spec: Specification, root: unknown): { schema: Node; complete: boolean } {
  const active = new Set<Shape>();
  let omitted = 0;
  let size = 0;

  function omit(): Node {
    omitted++;
    return {};
  }

  function pick(constraints: Node, checks: Record<string, (value: unknown) => boolean>): Node {
    const picked: Node = {};
    for (const [key, valid] of Object.entries(checks)) {
      const value = constraints[key];
      if (value === undefined) continue;
      if (valid(value)) picked[key] = value;
      else omitted++;
    }
    return picked;
  }

  function numeric(type: string, constraints: Node): Node {
    return { type, ...pick(constraints, {
      minimum: isNumber, maximum: isNumber, exclusiveMinimum: isNumber, exclusiveMaximum: isNumber,
      multipleOf: value => isNumber(value) && value > 0,
    }) };
  }

  function text(constraints: Node): Node {
    const { format, ...rest } = pick(constraints, {
      minLength: isCount, maxLength: isCount, format: value => typeof value === 'string', pattern: value => {
        try {
          return typeof value === 'string' && Boolean(new RegExp(value, 'u'));
        } catch {
          return false;
        }
      },
    });
    // Other formats, such as password, only describe the value.
    return { type: 'string', ...rest, ...(formats.includes(format as string) ? { format } : {}) };
  }

  function object({ properties, required, constraints }: Shape): Node {
    const { additionalProperties } = constraints;
    // Without the omitted patterns, this keyword would refuse the names they allow.
    const others = constraints.patternProperties === undefined ? additionalProperties : undefined;
    // Assertions exempt a named field from additionalProperties, so repeat it for a required field without a schema.
    const known = new Map([...required].map((name): [string, unknown] => [name, others ?? true]));
    for (const [name, schema] of properties) known.set(name, schema);
    // A response leaves these out even when the schema requires them.
    for (const [name, schema] of known)
      if (spec.shape(schema).constraints.writeOnly === true) known.delete(name);
    const needed = [...required].filter(name => known.has(name));
    return {
      type: 'object',
      ...(known.size ? { properties: Object.fromEntries(Array.from(known, ([name, schema]) => [name, convert(schema)])) } : {}),
      ...(needed.length ? { required: needed } : {}),
      ...(others === undefined || others === true ? {} : { additionalProperties: others === false ? false : convert(others) }),
    };
  }

  function typed(type: unknown, shape: Shape): Node {
    const { constraints } = shape;
    switch (type) {
      case 'null': case 'boolean': return { type };
      case 'string': return text(constraints);
      case 'number': case 'integer': return numeric(type, constraints);
      case 'object': return object(shape);
      case 'array': return {
        type,
        // Without the omitted leading items, this keyword would apply to them too.
        items: convert(constraints.prefixItems === undefined ? constraints.items ?? true : true),
        ...pick(constraints, { minItems: isCount, maxItems: isCount, uniqueItems: value => typeof value === 'boolean' }),
      };
      default: return omit();
    }
  }

  function anyValue(schemas: Node[]): Node {
    return schemas.length === 1 ? schemas[0] : { anyOf: schemas };
  }

  function withoutNull(shape: Shape): Node {
    const { constraints } = shape;
    if (Object.keys(constraints).some(key => !checked.has(key) && !isAnnotation(key))) omit();
    if (constraints.enum !== undefined) {
      // A listed value can break a limit beside it.
      const { type, enum: _, nullable, format, ...limits } = constraints;
      if (shape.unions.length || formats.includes(format as string) || Object.keys(limits).some(key => checked.has(key))) omit();
      const values = listOf(constraints.enum);
      return values.length && values.every(isPrimitive) ? { enum: values } : omit();
    }
    const alternatives = spec.alternatives(shape);
    if (alternatives) {
      if (!alternatives.schemas.length) return omit();
      const before = omitted;
      const schemas = alternatives.schemas.map(convert);
      // Loosened alternatives can overlap, and oneOf would then refuse a valid body.
      return { [omitted === before ? alternatives.keyword : 'anyOf']: schemas };
    }
    const types = typesOf(shape);
    if (types.length) return anyValue(types.map(type => typed(type, shape)));
    return Object.keys(constraints).some(key => key !== 'nullable' && checked.has(key)) ? omit() : {};
  }

  function convert(schema: unknown): Node {
    spec.visit();
    const shape = spec.shape(schema);
    if (active.has(shape) || active.size >= maxSchemaDepth || ++size > maxSchemaSize) return omit();
    active.add(shape);
    const converted = withoutNull(shape);
    active.delete(shape);
    return shape.constraints.nullable === true ? { anyOf: [converted, { type: 'null' }] } : converted;
  }

  const schema = convert(root);
  return { schema, complete: !omitted };
}

/** The JSON schemas of a body by media type. */
function jsonSchemasOf({ content }: Node): Map<string, unknown> {
  const media = Object.entries(nodeOf(content)).filter(([type]) => /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(type));
  return new Map(media.map(([type, value]) => {
    // Without a schema, the body can be any JSON.
    const { schema = true } = nodeOf(value);
    return [type.toLowerCase().replace(/\s/g, '').replace(/;charset=[^;]*/, ''), schema];
  }));
}

function serverAddress(servers: unknown[]): string | undefined {
  if (!servers.length) return;
  const { url, variables = {} } = nodeOf(servers[0]);
  if (typeof url !== 'string') invalid();
  const values = nodeOf(variables);
  const address = url.replace(/\{([^{}]+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(nodeOf(values[name]).default) : match);
  // The lookbehind keeps a long run of slashes from taking quadratic time.
  return address.replace(/(?<!\/)\/+$/, '');
}

/** The lowest documented success or redirect status. A range counts as its first status, after an exact entry for it. */
function expectedResponse(responses: Node): { status: number; response: unknown } | undefined {
  // Object keys that look like numbers are already in ascending order.
  const candidates = ['2', '3'].flatMap(digit =>
    [`${digit}00`, `${digit}XX`, `${digit}xx`, ...Object.keys(responses).filter(status => /^\d{3}$/.test(status) && status[0] === digit)]);
  const key = [...candidates, 'default'].find(status => Object.hasOwn(responses, status));
  return key && { status: key === 'default' ? 200 : Number(key.replace(/xx$/i, '00')), response: responses[key] };
}

function parametersOf(spec: Specification, { item, operation }: Operation): Map<string, Node> {
  return new Map([...listOf(item.parameters), ...listOf(operation.parameters)].map(value => {
    const parameter = spec.resolve(value);
    // Only header names ignore case.
    const name = parameter.in === 'header' ? String(parameter.name).toLowerCase() : parameter.name;
    return [`${parameter.in} ${name}`, parameter];
  }));
}

/** Refuses an address that is unsupported or may hold a credential. Drafts and comparisons both rely on this check. */
function draftScenario(name: string, url: string, method: string, status: number | undefined): Scenario {
  return validateScenario({ format: 'casewright-scenario/v1', kind: 'api', payload: { title: name.slice(0, 160), url, method, status } });
}

/** Turn a local OpenAPI 3.x JSON or YAML file into unapproved drafts, one for each operation. */
export function importOpenApi(source: string): OpenApiImport {
  const spec = new Specification(source);
  if (!spec.operations.length) throw new Error('The specification has no operations.');
  const drafts: OpenApiDraft[] = [];
  const warnings: string[] = [];
  let skipped = 0;
  let placed = false;

  for (const entry of spec.operations) {
    const { method, route, item, operation } = entry;
    const address = serverAddress(listOf(operation.servers ?? item.servers ?? spec.root.servers));
    const absolute = address !== undefined && /^[a-z][a-z\d+.-]*:/i.test(address);
    const base = absolute ? address : `${placeholder}/${address ?? ''}`.replace(/(?<!:)\/+/g, '/').replace(/\/$/, '');
    const expected = expectedResponse(nodeOf(operation.responses));
    const name = `${method} ${route}`;
    let scenario: Scenario;
    try {
      scenario = draftScenario(name, base + route, method, expected?.status);
    } catch {
      // The path may hold a credential, so only count it.
      skipped++;
      continue;
    }
    placed ||= !absolute;

    const needsInput = /\{/.test(route) || [...parametersOf(spec, entry).values()].some(({ required }) => required === true) ||
      (operation.requestBody !== undefined && spec.resolve(operation.requestBody).required === true);
    if (needsInput) warnings.push(`${name}: Add the path values, required parameters or request body before approval.`);

    const bodies = jsonSchemasOf(method === 'HEAD' ? {} : spec.resolve(expected.response));
    const body = bodies.get('application/json') ?? [...bodies.values()][0];
    let assertions: ScenarioAssertion[] = [];
    if (body !== undefined) {
      const { schema, complete } = toAssertionSchema(spec, body);
      try {
        assertions = validateAssertions([{ check: 'schema', path: '', schema }]);
        if (!complete) warnings.push(`${name}: Part of the response schema cannot be checked and was left out.`);
      } catch {
        warnings.push(`${name}: The response schema was left out because it may contain sensitive data or is not valid.`);
      }
    }
    drafts.push({ scenario, assertions });
  }

  if (placed) warnings.unshift(`No absolute server address was found, so drafts use ${placeholder}. Set the test address before approval.`);
  if (skipped) warnings.push(`Operations skipped: ${skipped}. Each has an unsupported address, method or response, or a possible credential.`);
  return { drafts, warnings };
}

// What a body can hold, across all alternatives of its schema.
type View = {
  // Undefined when any type is allowed.
  types?: Set<unknown>;
  // The types that at least one alternative allows without listing their values. Undefined when that is any type.
  open?: Set<unknown>;
  // The values that the alternatives list. Those of an open type limit nothing.
  values: Set<string>;
  properties: Map<string, unknown>;
  required: Set<string>;
  items: unknown;
  // The schema of the fields without a name of their own, or undefined when there can be none.
  others: unknown;
  // The alternatives that can be an object, with the values that each lists for its fields.
  variants: Variant[];
};
type Variant = {
  schema: unknown;
  values: Map<string, Set<string>>;
  // Every field that the variant lists or requires, including the hidden ones.
  named: Set<string>;
  // The documented schema of any other field, or undefined when the variant describes none or hides them.
  dictionary: unknown;
};

function viewOf(spec: Specification, root: unknown, hidden: 'readOnly' | 'writeOnly'): View {
  const schemas = new Set([root]);
  const types = new Set<unknown>();
  const open = new Set<unknown>();
  const values = new Set<string>();
  const properties = new Map<string, unknown[]>();
  const items: unknown[] = [];
  const others: unknown[] = [];
  const variants: View['variants'] = [];
  let required: Set<string> | undefined;
  let anyType = false;

  // Alternatives added inside the loop are visited too.
  for (const schema of schemas) {
    spec.visit();
    const shape = spec.shape(schema);
    const { constraints } = shape;
    if (constraints.nullable === true) for (const allowed of [types, open]) allowed.add('null');
    const alternatives = spec.alternatives(shape);
    if (alternatives) {
      for (const alternative of alternatives.schemas) schemas.add(alternative);
      continue;
    }
    if (isImpossible(shape)) continue;
    const allowed = constraints.enum && listOf(constraints.enum);
    const own = allowed ? allowed.map(jsonType) : typesOf(shape);
    for (const type of own) types.add(type);
    if (!own.length) anyType = true;
    if (allowed) for (const value of allowed) values.add(JSON.stringify(value));
    else for (const type of own) open.add(type);
    if (!own.length || own.includes('array')) items.push(constraints.items ?? true);
    if (own.length && !own.includes('object')) continue;
    // A pattern may describe a field instead, so the dictionary says nothing certain about it.
    const dictionary = constraints.patternProperties === undefined ? shape.others || undefined : undefined;
    const visible = new Map([...shape.required].map((name): [string, unknown] => [name, dictionary ?? true]));
    for (const [name, property] of shape.properties) visible.set(name, property);
    const fieldValues = new Map<string, Set<string>>();
    for (const [name, property] of visible) {
      const { [hidden]: isHidden, enum: known } = spec.shape(property).constraints;
      if (isHidden === true) {
        visible.delete(name);
        continue;
      }
      properties.set(name, [...properties.get(name) ?? [], property]);
      if (known) fieldValues.set(name, new Set(listOf(known).map(value => JSON.stringify(value))));
    }
    const other = shape.others ?? true;
    const isOtherHidden = spec.shape(other).constraints[hidden] === true;
    if (other !== false && !isOtherHidden) others.push(other);
    variants.push({
      schema, values: fieldValues, named: new Set([...shape.properties.keys(), ...shape.required]),
      dictionary: isOtherHidden ? undefined : dictionary,
    });
    const needed = new Set([...shape.required].filter(name => visible.has(name)));
    // A field is guaranteed only when every alternative requires it.
    required = required ? required.intersection(needed) : needed;
  }

  return {
    types: anyType ? undefined : types,
    open: anyType ? undefined : open,
    values,
    properties: new Map(Array.from(properties, ([name, found]) => [name, spec.combine('anyOf', found)])),
    required: required ?? new Set(),
    items: items.length ? spec.combine('anyOf', items) : true,
    others: others.length ? spec.combine('anyOf', others) : undefined,
    variants,
  };
}

const allowsValue = ({ open, values }: View, value: string) =>
  !open || allowsType([...open], jsonType(JSON.parse(value))) || values.has(value);

const field = (at: string, name: string) => `${at}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
const place = (start: string, at: string) => at ? `${start} ${at}` : start;

type Contracts = { before: Specification; after: Specification };
type Report = (kind: ContractBreakingChange['kind'], location?: string) => void;

/** A field that tells variants apart, because they list different values for it. */
function tagOf({ variants }: View): string | undefined {
  const lists = new Map<string, Set<string>>();
  for (const { values } of variants) {
    for (const [name, listed] of values) {
      const first = lists.get(name) ?? listed;
      if (listed.size !== first.size || !listed.isSubsetOf(first)) return name;
      lists.set(name, first);
    }
  }
}

function onlyField(view: View, name: string): View {
  return {
    ...view, others: undefined, required: view.required.intersection(new Set([name])),
    properties: new Map([...view.properties].filter(([key]) => key === name)),
  };
}

/** The schema of a field across all variants, which can describe it by name or only as a dictionary value. */
function fieldSchema(spec: Specification, { properties, variants }: View, name: string): unknown {
  const schemas = variants.filter(({ named, dictionary }) => dictionary !== undefined && !named.has(name)).map(({ dictionary }) => dictionary);
  if (properties.has(name)) schemas.unshift(properties.get(name));
  return schemas.length ? spec.combine('anyOf', schemas) : undefined;
}

/** Whether a variant allows this JSON value for a field, which it may describe without listing values. */
function variantAllows(spec: Specification, { schema, values: lists }: Variant, name: string, value: string): boolean {
  spec.visit();
  const listed = lists.get(name);
  if (listed) return listed.has(value);
  const { properties, constraints } = spec.shape(schema);
  // A pattern can allow a name that additionalProperties would refuse.
  const others = constraints.patternProperties === undefined ? constraints.additionalProperties : true;
  const property = properties.get(name) ?? others ?? true;
  if (property === false) return false;
  // Only the types and values matter here, and neither depends on the hidden fields.
  return allowsValue(viewOf(spec, property, 'readOnly'), value);
}

/** The variants that allow these values of the tag, or that list none when no values are given. */
function variantsFor(spec: Specification, { variants }: View, tag: string, tagged?: string[]): unknown {
  const matching = variants.filter(variant => tagged ? variantAllows(spec, variant, tag, tagged[0]) : !variant.values.has(tag));
  if (!matching.length) return;
  const schema = spec.combine('anyOf', matching.map(variant => variant.schema));
  return tagged ? spec.combine('allOf', [schema, spec.tagged(tag, tagged)]) : schema;
}

/** The tag values listed in either version that the old one allows, grouped by the variants that allow them. */
function tagGroups({ before, after }: Contracts, old: View, current: View, tag: string): string[][] {
  const listed = new Set([...old.variants, ...current.variants].flatMap(({ values }) => [...values.get(tag) ?? []]));
  const groups = Map.groupBy(listed, value => {
    const allowed = old.variants.map(variant => variantAllows(before, variant, tag, value));
    return allowed.includes(true) ? [...allowed, ...current.variants.map(variant => variantAllows(after, variant, tag, value))].join() : '';
  });
  groups.delete('');
  return [...groups.values()];
}

/** Whether some value is allowed by both. */
function sharesValue(first: View, second: View): boolean {
  if (!first.open || !second.open || commonTypes([...first.open], [...second.open]).length) return true;
  return [...first.values].some(value => allowsValue(second, value)) || [...second.values].some(value => allowsValue(first, value));
}

/** Whether the second schema can take over the bodies of the first that leave out the tag. */
function takesOver(
  from: Specification, to: Specification, [first, second]: [unknown, unknown], hidden: 'readOnly' | 'writeOnly',
  tag?: string, seen = new Set<string>(),
): boolean {
  const key = `${from.id(from.shape(first))} ${to.id(to.shape(second))} ${tag !== undefined}`;
  if (seen.has(key)) return true;
  seen.add(key);
  const old = viewOf(from, first, hidden);
  const view = viewOf(to, second, hidden);
  if (!sharesValue(old, view)) return false;
  if (old.variants.length && view.variants.length) {
    if ([...view.required].some(name => name !== tag && !old.required.has(name))) return false;
    for (const name of old.properties.keys()) {
      if (name === tag) continue;
      const schema = fieldSchema(to, view, name);
      if (schema !== undefined) {
        if (!takesOver(from, to, [old.properties.get(name), schema], hidden, undefined, seen)) return false;
      } else if (view.variants.every(variant => !variant.named.has(name) && isClosed(to.shape(variant.schema)))) return false;
    }
  }
  const bothArrays = [old, view].every(({ types }) => !types || types.has('array'));
  return !bothArrays || takesOver(from, to, [old.items, view.items], hidden, undefined, seen);
}

// A pattern can allow a name that additionalProperties would refuse.
const isClosed = ({ others, constraints }: Shape) => others === false && constraints.patternProperties === undefined;

/** Whether a variant that could leave out the tag now has to include it, and no other variant takes over its bodies. */
function needsTag(from: Specification, to: Specification, old: View, current: View, hidden: 'readOnly' | 'writeOnly', tag: string): boolean {
  const split = (spec: Specification, { variants }: View) =>
    Map.groupBy(variants, ({ schema }) => viewOf(spec, schema, hidden).required.has(tag));
  const now = split(to, current);
  const needing = now.get(true) ?? [];
  if (!needing.length) return false;
  const free = now.get(false) ?? [];
  return (split(from, old).get(false) ?? []).some(variant => {
    const matches = needing.some(other => [...variant.values.get(tag) ?? [], ...other.values.get(tag) ?? []]
      .some(value => variantAllows(from, variant, tag, value) && variantAllows(to, other, tag, value)));
    return matches && !free.some(other => takesOver(from, to, [variant.schema, other.schema], hidden, tag));
  });
}

/** Visit each pair of matching schemas once, at the shallowest place that uses it. */
function compareSchemas(
  contracts: Contracts, schemas: [before: unknown, after: unknown], hidden: 'readOnly' | 'writeOnly',
  compare: (before: View, after: View, at: string) => void,
) {
  const { before, after } = contracts;
  const seen = new Set<string>();
  const queue = [{ schemas, at: '' }];
  for (const { schemas: [old, current], at } of queue) {
    const key = `${before.id(before.shape(old))} ${after.id(after.shape(current))}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let oldView = viewOf(before, old, hidden);
    let view = viewOf(after, current, hidden);
    const tag = tagOf(oldView) ?? tagOf(view);
    if (tag !== undefined) {
      const pairs = [...tagGroups(contracts, oldView, view, tag), undefined]
        .map((values): [unknown, unknown] => [variantsFor(before, oldView, tag, values), variantsFor(after, view, tag, values)])
        .filter(pair => !pair.includes(undefined));
      for (const pair of pairs) queue.push({ schemas: pair, at });
      // Together the variants would hide a change to one of them, so compare only the tag here.
      if (pairs.length) {
        const needed = hidden === 'readOnly'
          ? needsTag(before, after, oldView, view, hidden, tag) : needsTag(after, before, view, oldView, hidden, tag);
        oldView = onlyField(oldView, tag);
        view = onlyField(view, tag);
        // The field is required across all variants only when each requires it, and the pairs above always include it.
        if (needed) (hidden === 'readOnly' ? view : oldView).required.add(tag);
      }
    }
    compare(oldView, view, at);
    for (const name of new Set([...oldView.properties.keys(), ...view.properties.keys()])) {
      // A response field that lost its name is already reported as removed.
      if (hidden === 'writeOnly' && !view.properties.has(name)) continue;
      // When both versions name the field, a change to the dictionary beside it is reported once, on its own.
      const fields: [unknown, unknown] = oldView.properties.has(name) && view.properties.has(name)
        ? [oldView.properties.get(name), view.properties.get(name)]
        : [fieldSchema(before, oldView, name), fieldSchema(after, view, name)];
      if (!fields.includes(undefined)) queue.push({ schemas: fields, at: field(at, name) });
    }
    // An old body of any type could also be an array or a dictionary. A new one is reported as a whole.
    const bothAllow = (type: string) => (!oldView.types || oldView.types.has(type)) && view.types?.has(type);
    if (bothAllow('array')) queue.push({ schemas: [oldView.items, view.items], at: `${at}/*` });
    if (bothAllow('object') && oldView.others !== undefined && view.others !== undefined)
      queue.push({ schemas: [oldView.others, view.others], at: `${at}/*` });
  }
}

/** Whether the first allows a type or listed value that the second does not. */
function exceeds(first: View, second: View) {
  if (!second.open) return false;
  if (!first.open || ![...first.open].every(type => allowsType([...second.open], type))) return true;
  return [...first.values].some(value => !allowsValue(second, value));
}

function overlaps({ types: first }: View, { types: second }: View) {
  if (!first || !second) return true;
  return commonTypes([...first], [...second]).length > 0;
}

function compareTypes(before: View, after: View, location: string, report: Report) {
  // Without a documented type, a consumer had no guarantee to lose.
  if (!before.types?.size) return;
  if (!overlaps(before, after)) return report('response-type-changed', location);
  if (exceeds(before, after)) report('response-type-narrowed', location);
  if (exceeds(after, before)) report('response-type-widened', location);
}

function responseFor(responses: Node, status: string): unknown {
  const key = [status, `${status[0]}XX`, 'default'].find(name => Object.hasOwn(responses, name));
  return key && responses[key];
}

function compareResponses(contracts: Contracts, before: Operation, after: Operation, report: Report) {
  const documented = nodeOf(before.operation.responses);
  const current = nodeOf(after.operation.responses);
  // A status that only one version names was covered by a range or the default in the other.
  for (const status of new Set([...Object.keys(documented), ...Object.keys(current)])) {
    const old = responseFor(documented, status);
    if (old === undefined || status.startsWith('x-')) continue;
    const response = responseFor(current, status);
    const success = /^2/.test(status);
    if (response === undefined) {
      if (success) report('response-removed', status);
      continue;
    }
    const oldSchemas = jsonSchemasOf(contracts.before.resolve(old));
    const schemas = jsonSchemasOf(contracts.after.resolve(response));
    for (const [type, oldSchema] of oldSchemas) {
      const start = oldSchemas.size > 1 ? `${status} ${type}` : status;
      if (schemas.has(type)) compareBodies(contracts, [oldSchema, schemas.get(type)], start, report);
      else if (success) report('response-removed', start);
    }
  }
}

function compareBodies(contracts: Contracts, schemas: [before: unknown, after: unknown], start: string, report: Report) {
  compareSchemas(contracts, schemas, 'writeOnly', (old, view, at) => {
    compareTypes(old, view, place(start, at), report);
    if (!view.types?.has('object')) return;
    for (const name of old.properties.keys()) {
      if (!view.properties.has(name)) report('response-field-removed', place(start, field(at, name)));
      else if (old.required.has(name) && !view.required.has(name)) report('response-field-optional', place(start, field(at, name)));
    }
  });
}

function compareRequests(contracts: Contracts, before: Operation, after: Operation, report: Report) {
  const known = parametersOf(contracts.before, before);
  for (const [key, { in: position, name, required }] of parametersOf(contracts.after, after))
    // A path value is part of the address, so its name can change.
    if (position !== 'path' && required === true && known.get(key)?.required !== true)
      report('request-field-required', `${position} parameter ${name}`);

  const bodyOf = (spec: Specification, { requestBody = {} }: Node) => spec.resolve(requestBody);
  const oldBody = bodyOf(contracts.before, before.operation);
  const body = bodyOf(contracts.after, after.operation);
  if (body.required === true && oldBody.required !== true) report('request-field-required', 'body');
  const schemas = jsonSchemasOf(body);
  const oldSchemas = jsonSchemasOf(oldBody);
  for (const [type, oldSchema] of oldSchemas) {
    if (!schemas.has(type)) continue;
    const start = oldSchemas.size > 1 ? `body ${type}` : 'body';
    compareSchemas(contracts, [oldSchema, schemas.get(type)], 'readOnly', (old, view, at) => {
      for (const name of view.required) if (!old.required.has(name)) report('request-field-required', place(start, field(at, name)));
    });
  }
}

async function dependentsOf({ root }: Specification, { method, route }: Operation, graph: Pick<GraphStore, 'queryDependents'>) {
  // The indexer decides how an endpoint is named in the graph.
  const { edges } = indexOpenApi('openapi', { servers: root.servers, paths: { [route]: { [method.toLowerCase()]: {} } } });
  const found = new Map<string, GraphDependent>();
  for (const { from } of edges) {
    for (const dependent of await graph.queryDependents(from)) {
      const key = JSON.stringify([dependent.kind, dependent.key]);
      if (dependent.confidence === 'verified' || !found.has(key)) found.set(key, dependent);
    }
  }
  return [...found.values()];
}

/** The method and path as a comparison may show them. */
function endpointName({ method, route }: Operation): string {
  const name = `${method} ${route}`;
  checkSecret('Specification', name);
  try {
    // Only the address matters here, and drafts do not support every method.
    draftScenario(name, placeholder + route, 'GET', 200);
    return name;
  } catch {
    // Leaving out the change would hide that it breaks consumers.
    return `${method} (address withheld)`;
  }
}

/** Refuse a location that a draft assertion could not contain either. */
function checkLocation(location: string) {
  // Some checks only recognize a whole name, so check each one without the text around it.
  const [, parameter, pointer = ''] = /^(?:\S+ parameter (.*)|\S+ (?:[^\s/]\S* )?\/(.*))$/s.exec(location) ?? [];
  const names = parameter === undefined ? pointer.split('/').map(name => name.replaceAll('~1', '/').replaceAll('~0', '~')) : [parameter];
  for (const text of [location, ...names]) checkSecrets(text, ['Specification']);
}

/**
 * List the changes that can break a consumer of the old specification. The graph must still describe the old one,
 * because indexing the new file removes the links to its deleted endpoints.
 */
export async function diffOpenApiContracts(
  before: string, after: string, graph?: Pick<GraphStore, 'queryDependents'>,
): Promise<ContractBreakingChange[]> {
  const contracts = { before: new Specification(before), after: new Specification(after) };
  // Renaming a path parameter does not change the address.
  const address = ({ method, route }: Operation) => `${method} ${route.replace(/\{[^{}]*\}/g, '{}')}`;
  const current = new Map(contracts.after.operations.map(operation => [address(operation), operation]));
  const changes: ContractBreakingChange[] = [];
  for (const operation of contracts.before.operations) {
    const reported = new Set<string>();
    const found: Omit<ContractBreakingChange, 'dependents'>[] = [];
    const report: Report = (kind, location) => {
      // Several variants of a body can have the same change.
      const change = `${kind} ${location}`;
      if (reported.has(change)) return;
      reported.add(change);
      if (location) checkLocation(location);
      found.push({ kind, severity: severities[kind], endpoint: endpointName(operation), ...(location && { location }) });
    };
    const match = current.get(address(operation));
    if (match) {
      compareRequests(contracts, operation, match, report);
      compareResponses(contracts, operation, match, report);
    } else report('endpoint-removed');
    if (!found.length) continue;
    const dependents = graph ? await dependentsOf(contracts.before, operation, graph) : [];
    changes.push(...found.map(change => ({ ...change, dependents })));
  }
  return changes;
}

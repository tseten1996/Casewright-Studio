// A specification is untrusted data. Nothing here opens a file or a network connection.
import { type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';
import { indexOpenApi } from './graph-indexer.js';
import type { GraphDependent, GraphStore } from './memory-store.js';
import { type Branch, Coverage, everySibling, fieldOf, isRefused, someSibling } from './openapi-coverage.js';
import {
  type Node, type Operation, type Shape, Specification, addTo, allowsTypeIn, comparedPerItem, formats, invalid, isAnnotation, isCount,
  isNode, isNumber, isPrimitive, jsonType, listOf, maxBytes, maxNesting, nodeOf, sizeOf, tooLarge, typesOf,
} from './openapi-spec.js';
import { type Scenario, validateScenario } from './scenario.js';
import { checkSecret } from './sensitive.js';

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

const maxSchemaDepth = 32;
const maxSchemaSize = 2_000;
// Reading a class such as \p{L} takes far longer than reading its name, and it is read again for each use.
const unicodeClassCost = 200;
const plainClassCost = 20;
// A graph query takes about as long as handling this many items.
const queryCost = 100;
const placeholder = 'http://127.0.0.1';

const checked = new Set([
  'type', 'nullable', 'enum', 'items', 'additionalProperties', 'minItems', 'maxItems', 'uniqueItems',
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
]);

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

  function isPattern(value: unknown) {
    if (typeof value !== 'string') return false;
    spec.spendWritten(value);
    const classes = (letters: RegExp) => value.split(letters).length - 1;
    spec.spend(unicodeClassCost * classes(/\\p/i) + plainClassCost * classes(/\\[dsw]/i));
    try {
      return Boolean(new RegExp(value, 'u'));
    } catch {
      return false;
    }
  }

  function text(constraints: Node): Node {
    const { format, ...rest } = pick(constraints, {
      minLength: isCount, maxLength: isCount, format: value => typeof value === 'string', pattern: isPattern,
    });
    // Other formats, such as password, only describe the value.
    return { type: 'string', ...rest, ...(formats.includes(format as string) ? { format } : {}) };
  }

  function object({ properties, required, constraints }: Shape): Node {
    const { additionalProperties } = constraints;
    // Each use writes the names again.
    for (const name of properties.keys()) spec.spendWritten(name);
    for (const name of required) {
      spec.spendWritten(name);
      // A required field without a schema is also written as a property below.
      if (!properties.has(name)) spec.spendWritten(name);
    }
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
      for (const value of values) {
        if (typeof value === 'string') spec.spendWritten(value);
        else spec.spendOutput(1);
      }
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
    // Many schemas can lead to this shape, and each goes through all of its keywords.
    spec.spendOutput(1);
    spec.spend(sizeOf(shape.constraints));
    active.add(shape);
    const converted = withoutNull(shape);
    active.delete(shape);
    return shape.constraints.nullable === true ? { anyOf: [converted, { type: 'null' }] } : converted;
  }

  const schema = convert(root);
  return { schema, complete: !omitted };
}

type Bodies = { schemas: Map<string, unknown>; length: number };
const bodiesOf = new WeakMap<Node, Bodies>();

function readBodies(spec: Specification, content: Node): Bodies {
  spec.spend(sizeOf(content));
  const schemas = new Map<string, unknown>();
  let length = 0;
  for (const [type, value] of Object.entries(content)) {
    spec.spendText(type.length);
    if (!/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(type)) continue;
    // Without a schema, the body can be any JSON.
    const { schema = true } = nodeOf(value);
    const name = type.toLowerCase().replace(/\s/g, '').replace(/;charset=[^;]*/, '');
    schemas.set(name, schema);
    length += name.length;
  }
  return { schemas, length };
}

/** The JSON schemas of a body by media type. Many operations can share a body, and each goes through all of its types. */
function jsonSchemasOf(spec: Specification, { content: value }: Node): Map<string, unknown> {
  const content = nodeOf(value);
  if (!bodiesOf.has(content)) bodiesOf.set(content, readBodies(spec, content));
  const { schemas, length } = bodiesOf.get(content);
  spec.spend(schemas.size);
  spec.spendText(length);
  return schemas;
}

function serverAddress(spec: Specification, servers: unknown[]): string | undefined {
  if (!servers.length) return;
  const { url, variables = {} } = nodeOf(servers[0]);
  if (typeof url !== 'string') invalid();
  const values = nodeOf(variables);
  const variable = /\{([^{}]+)\}/g;
  const textOf = (match: string, name: string) => Object.hasOwn(values, name) ? spec.label(nodeOf(values[name]).default) : match;
  // A short address can repeat a long value, so count the whole result before any of it is written.
  spec.spendOutput(1, url.length);
  let bytes = Buffer.byteLength(url);
  // How many bytes each variable adds, measured once because an address can repeat it.
  const added = new Map<string, number>();
  for (const [match, name] of url.matchAll(variable)) {
    const text = textOf(match, name);
    spec.spendOutput(1, text.length);
    if (!added.has(name)) added.set(name, Buffer.byteLength(text) - Buffer.byteLength(match));
    bytes += added.get(name);
  }
  // Like the file itself, an address has a limit.
  if (bytes > maxBytes) tooLarge();
  const address = url.replace(variable, textOf);
  // The lookbehind keeps a long run of slashes from taking quadratic time.
  return address.replace(/(?<!\/)\/+$/, '');
}

/** The lowest documented success or redirect status. A range counts as its first status, after an exact entry for it. */
function expectedResponse(spec: Specification, responses: Node): { status: number; response: unknown } | undefined {
  spec.spend(sizeOf(responses));
  // Object keys that look like numbers are already in ascending order.
  const candidates = ['2', '3'].flatMap(digit =>
    [`${digit}00`, `${digit}XX`, `${digit}xx`, ...Object.keys(responses).filter(status => /^\d{3}$/.test(status) && status[0] === digit)]);
  const key = [...candidates, 'default'].find(status => Object.hasOwn(responses, status));
  return key && { status: key === 'default' ? 200 : Number(key.replace(/xx$/i, '00')), response: responses[key] };
}

function parametersOf(spec: Specification, { item, operation }: Operation): Map<string, Node> {
  const lists = [listOf(item.parameters), listOf(operation.parameters)];
  spec.spend(lists[0].length + lists[1].length);
  return new Map(lists.flat().map(value => {
    const parameter = spec.resolve(value);
    const [position, name] = [spec.label(parameter.in), spec.label(parameter.name)];
    spec.spendText(position.length + name.length);
    // Only header names ignore case.
    return [`${position} ${position === 'header' ? name.toLowerCase() : name}`, parameter];
  }));
}

/** Count a scenario before its address and title are written. */
function spendScenario(spec: Specification, route: string, address = '') {
  // A scenario has a fixed number of fields besides the text.
  spec.spendOutput(8);
  // The title, the address and two warnings can each repeat the route.
  for (const text of [address, route, route, route, route]) spec.spendWritten(text);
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
  // Operations usually share one list of servers.
  const addresses = new Map<unknown, string | undefined>();

  for (const entry of spec.operations) {
    const { method, route, item, operation } = entry;
    const servers = operation.servers ?? item.servers ?? spec.root.servers;
    if (!addresses.has(servers)) addresses.set(servers, serverAddress(spec, listOf(servers)));
    const address = addresses.get(servers);
    // Count this operation outside the check below, which skips an address that it refuses.
    spendScenario(spec, route, address);
    const absolute = address !== undefined && /^[a-z][a-z\d+.-]*:/i.test(address);
    const base = absolute ? address : `${placeholder}/${address ?? ''}`.replace(/(?<!:)\/+/g, '/').replace(/\/$/, '');
    const expected = expectedResponse(spec, nodeOf(operation.responses));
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

    const bodies = jsonSchemasOf(spec, method === 'HEAD' ? {} : spec.resolve(expected.response));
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
  // The fields that a dictionary in another allOf clause limits too, without that limit.
  unlimited: Map<string, unknown>;
  required: Set<string>;
  items: unknown;
  // The schema of the fields without a name of their own, or undefined when there can be none.
  others: unknown;
  // The alternatives that can be an object, with the values that each lists for its fields.
  variants: Variant[];
  // The exclusive unions, which refuse a body that several of their alternatives allow.
  exclusive: { arms: unknown[]; path: Branch[] }[];
  // The number of items that it holds.
  size: number;
};
type Variant = {
  schema: unknown;
  // The choices that lead to this variant.
  path: Branch[];
  // The visible fields that it always has.
  required: Set<string>;
  values: Map<string, Set<string>>;
  // Every field that the variant lists or requires, including the hidden ones.
  named: Set<string>;
  // The documented schema of any other field, or undefined when the variant describes none or hides them.
  dictionary: unknown;
  // Whether any other field can hold anything. An object is open unless it says otherwise.
  isOpen: boolean;
};

const justNull = { type: 'null' };
// A shape belongs to one specification, so its views last as long as that does.
const views = { readOnly: new WeakMap<Shape, View>(), writeOnly: new WeakMap<Shape, View>() };

/** The view of a schema, built once. It is shared, so it must not be changed. */
function viewOf(spec: Specification, schema: unknown, hidden: 'readOnly' | 'writeOnly'): View {
  const shape = spec.shape(schema);
  const known = views[hidden].get(shape);
  if (known) return known;
  const view = buildView(spec, schema, hidden);
  views[hidden].set(shape, view);
  return view;
}

const listedTexts = new WeakMap<unknown[], Set<string>>();
// How a specification writes each listed object, by its text with the names in order.
const writtenAs = new WeakMap<Specification, Map<string, Set<string>>>();

/** The JSON texts of an enum. The order of names means nothing in an object, so these have them in one order. */
function listedOf(spec: Specification, values: unknown[]): Set<string> {
  if (listedTexts.has(values)) return listedTexts.get(values);
  const texts = spec.listed(values);
  const listed = new Set<string>();
  for (const text of texts) {
    if (text[0] !== '[' && text[0] !== '{') {
      listed.add(text);
      continue;
    }
    // Reading the text again takes about as long as writing it did.
    spec.spendText(text.length);
    const ordered = spec.text(JSON.parse(text, (_, value) =>
      isNode(value) ? Object.fromEntries(Object.entries(value).sort(([one], [two]) => one < two ? -1 : 1)) : value));
    if (!writtenAs.has(spec)) writtenAs.set(spec, new Map());
    const written = writtenAs.get(spec);
    written.set(ordered, (written.get(ordered) ?? new Set()).add(text));
    listed.add(ordered);
  }
  listedTexts.set(values, listed);
  return listed;
}

/** Whether this describes nothing, as true does. */
const isAnything = ({ properties, required, unions, constraints }: Shape) =>
  !properties.size && !required.size && !unions.length && Object.keys(constraints).every(isAnnotation);

function buildView(spec: Specification, root: unknown, hidden: 'readOnly' | 'writeOnly'): View {
  const schemas = new Map<unknown, Branch[]>([[root, []]]);
  const types = new Set<unknown>();
  const open = new Set<unknown>();
  const values = new Set<string>();
  const properties = new Map<string, unknown[]>();
  const unlimited = new Map<string, unknown[]>();
  const limited = new Set<string>();
  const items: unknown[] = [];
  const others: unknown[] = [];
  const variants: View['variants'] = [];
  const exclusive: View['exclusive'] = [];
  let required: Set<string> | undefined;
  let anyType = false;
  let size = 0;
  // Everything that the view keeps is counted before it is added.
  const spend = (count: number) => {
    size += count;
    spec.spend(count);
  };

  // Alternatives added inside the loop are visited too.
  for (const [schema, path] of schemas) {
    spec.visit();
    // Each path is a copy, so following references through ever more unions would take quadratic time and memory.
    if (path.length > maxNesting) throw new Error('The specification is nested too deeply.');
    const shape = spec.shape(schema);
    const { constraints } = shape;
    spend(1 + shape.properties.size + shape.required.size + (constraints.enum ? listOf(constraints.enum).length : 0));
    if (constraints.nullable === true) for (const allowed of [types, open]) allowed.add('null');
    const alternatives = spec.alternatives(shape);
    if (alternatives) {
      const { keyword, schemas: arms } = alternatives;
      const outer = constraints.nullable === true ? [...path, { arms: [schema, justNull], own: 0, exclusive: false }] : path;
      spend(arms.length * (outer.length + 1));
      if (keyword === 'oneOf') exclusive.push({ arms, path: outer });
      for (const [own, arm] of arms.entries())
        // A schema that is reachable in two ways is not limited by the branches of either.
        schemas.set(arm, schemas.has(arm) ? [] : [...outer, { arms, own, exclusive: keyword === 'oneOf' }]);
      continue;
    }
    if (isRefused(shape)) continue;
    const allowed = constraints.enum && listOf(constraints.enum);
    const own = allowed ? allowed.map(jsonType) : typesOf(shape);
    for (const type of own) types.add(type);
    if (!own.length) anyType = true;
    if (allowed) for (const value of listedOf(spec, allowed)) {
      // A comparison reads the text of each value that both versions list.
      spend(value.length / comparedPerItem);
      values.add(value);
    }
    else for (const type of own) open.add(type);
    if (!own.length || own.includes('array')) items.push(constraints.items ?? true);
    if (own.length && !own.includes('object')) continue;
    // A pattern may describe a field instead, so the dictionary says nothing certain about it.
    const dictionary = constraints.patternProperties === undefined ? shape.others || undefined : undefined;
    const visible = new Map<string, unknown>();
    for (const name of [...shape.required, ...shape.properties.keys()]) {
      spend(shape.dictionaries.length);
      const property = fieldOf(spec, shape, name) ?? true;
      // No body can hold this field, so the object does not have it. A request that requires it still breaks a consumer.
      if (!isRefused(spec.shape(property)) || (hidden === 'readOnly' && shape.required.has(name))) visible.set(name, property);
    }
    const fieldValues = new Map<string, Set<string>>();
    for (const [name, property] of visible) {
      const { [hidden]: isHidden, enum: known } = spec.shape(property).constraints;
      if (isHidden === true) {
        visible.delete(name);
        continue;
      }
      addTo(properties, name, property);
      const written = shape.properties.get(name) ?? property;
      addTo(unlimited, name, written);
      if (property !== written && !isAnything(spec.shape(shape.others))) limited.add(name);
      if (!known) continue;
      // The list is shared, but each comparison of the variants goes through all of them.
      spend(listOf(known).length);
      fieldValues.set(name, listedOf(spec, listOf(known)));
    }
    const other = shape.others ?? true;
    const otherShape = spec.shape(other);
    const isOtherHidden = otherShape.constraints[hidden] === true;
    if (!isRefused(otherShape) && !isOtherHidden) others.push(other);
    const needed = new Set([...shape.required].filter(name => visible.has(name)));
    variants.push({
      schema, path, required: needed, values: fieldValues, named: new Set([...shape.properties.keys(), ...shape.required]),
      dictionary: isOtherHidden ? undefined : dictionary,
      isOpen: constraints.patternProperties === undefined && !isOtherHidden && isAnything(otherShape),
    });
    // A field is guaranteed only when every alternative requires it.
    required = required ? required.intersection(needed) : new Set(needed);
  }

  return {
    types: anyType ? undefined : types,
    open: anyType ? undefined : open,
    values,
    properties: new Map(Array.from(properties, ([name, found]) => [name, spec.combine('anyOf', found)])),
    unlimited: new Map(Array.from(limited, name => [name, spec.combine('anyOf', unlimited.get(name))])),
    required: required ?? new Set(),
    items: items.length ? spec.combine('anyOf', items) : true,
    others: others.length ? spec.combine('anyOf', others) : undefined,
    variants,
    exclusive,
    size,
  };
}

/** The type of a JSON text. Only a number has to be read. */
const typeOfText = (text: string) =>
  ({ '"': 'string', '[': 'array', '{': 'object' })[text[0]] ?? jsonType(JSON.parse(text));

const allowsValue = ({ open, values }: View, value: string) =>
  !open || allowsTypeIn(open, typeOfText(value)) || values.has(value);

// A place in a schema. Each one keeps only its own name, because a path can repeat a long name in very many places.
// The length is that of the whole path as JSON writes it.
// A change is left out when the same one is already reported at the place that covers this one.
type Place = { parent?: Place; text: string; depth: number; length: number; coveredBy?: Place };

function inside(parent: Place | undefined, text: string, length = text.length): Place {
  return {
    parent, text, depth: (parent?.depth ?? 0) + 1, length: (parent?.length ?? 0) + length,
    coveredBy: parent?.coveredBy && inside(parent.coveredBy, text, length),
  };
}

function field(spec: Specification, parent: Place | undefined, name: string): Place {
  spec.spendText(name.length);
  const text = name.replaceAll('~', '~0').replaceAll('/', '~1');
  return inside(parent, `/${text}`, spec.text(text).length);
}

/** Write a location, which is counted first. */
function locationOf(spec: Specification, start: string, at?: Place): string {
  spec.spendWritten(start);
  if (!at) return start;
  spec.spendOutput(at.depth, at.length);
  const texts: string[] = [];
  for (let place = at; place; place = place.parent) texts.push(place.text);
  return `${start} ${texts.reverse().join('')}`;
}

type Contracts = { before: Specification; after: Specification; coverage: Record<'readOnly' | 'writeOnly', Coverage> };
type Side = { spec: Specification; schema: unknown; view: View };
// The start of a location is a status, a parameter or "body". The report counts and writes the whole location.
type Report = (kind: ContractBreakingChange['kind'], start?: string, at?: Place) => void;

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

/**
 * The schema of a field across all variants, which can describe it by name or only as a dictionary value. An open
 * variant counts when it writes additionalProperties, unless countsOpen decides that for all of them.
 */
function fieldSchema(spec: Specification, { properties, variants }: View, name: string, countsOpen?: boolean): unknown {
  spec.spend(variants.length);
  const schemas: unknown[] = [];
  for (const { named, dictionary, isOpen } of variants) {
    if (named.has(name)) continue;
    if (isOpen && countsOpen !== undefined) {
      if (countsOpen) schemas.push(true);
    } else if (dictionary !== undefined) schemas.push(dictionary);
  }
  if (properties.has(name)) schemas.unshift(properties.get(name));
  return schemas.length ? spec.combine('anyOf', schemas) : undefined;
}

/** Whether a variant allows this JSON value for a field, which it may describe without listing values. */
function variantAllows(spec: Specification, { schema, values: lists }: Variant, name: string, value: string): boolean {
  spec.visit();
  spec.spendText(value.length);
  const listed = lists.get(name);
  if (listed) return listed.has(value);
  const property = fieldOf(spec, spec.shape(schema), name) ?? true;
  // Only the types and values matter here, and neither depends on the hidden fields.
  return allowsValue(viewOf(spec, property, 'readOnly'), value);
}

/** The variants that allow these values of the tag, or that list none when no values are given. */
function variantsFor(spec: Specification, { variants }: View, tag: string, tagged?: string[]): unknown {
  const matching = variants.filter(variant => tagged ? variantAllows(spec, variant, tag, tagged[0]) : !variant.values.has(tag));
  if (!matching.length) return;
  const schema = anyOfThese(spec, matching);
  if (!tagged) return schema;
  // Merging compares the texts as this specification writes them.
  const written = tagged.flatMap(value => [...writtenAs.get(spec)?.get(value) ?? [value]]);
  return spec.combine('allOf', [schema, spec.tagged(tag, written)]);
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

/** The new variants that accept every body of an old one, and whether an exclusive union lets one of them do so. */
function successors(coverage: Coverage, from: Specification, to: Specification, variant: Variant, variants: Variant[], absent?: string) {
  const old = { spec: from, schema: variant.schema };
  const options = { type: 'object', absent };
  const found = variants.filter(({ schema }) => coverage.covers(old, { spec: to, schema }, options));
  const accepted = found.some(({ path }) => path.every(branch => !branch.exclusive || everySibling(branch, schema => {
    // An open object can also hold the fields of a rival, so requiring different fields does not keep them apart.
    const rival = { spec: to, schema };
    return coverage.disjoint(old, rival, options) || coverage.alreadyRefused({ spec: from, path: variant.path }, rival, absent);
  })));
  return { found, accepted };
}

/**
 * Whether bodies that could leave out the tag now have to include it. In a response the versions trade places, because
 * there the new bodies must keep the old promise.
 */
function needsTag(coverage: Coverage, from: Side, to: Side, tag: string, isRequest: boolean): boolean {
  const { variants } = to.view;
  return from.view.variants.some(variant => {
    if (variant.required.has(tag)) return false;
    const { found, accepted } = successors(coverage, from.spec, to.spec, variant, variants, tag);
    if (accepted) return false;
    // Only the tag can now tell the alternatives apart.
    if (found.length) return true;
    // Copying a long list for each pair of variants would cost time that no visit counts.
    const bothAllow = (other: Variant, values: Iterable<string> = []) => {
      for (const value of values) if (variantAllows(from.spec, variant, tag, value) && variantAllows(to.spec, other, tag, value)) return true;
      return false;
    };
    const partners = variants.filter(other => (!variant.values.has(tag) && !other.values.has(tag)) ||
      bothAllow(other, variant.values.get(tag)) || bothAllow(other, other.values.get(tag)));
    if (partners.some(({ required }) => required.has(tag))) return true;
    // Another change to a partner without the tag is found when the two are compared.
    return isRequest && variants.length > 0 && !partners.length;
  });
}

/** The fields that a variant without a tag newly requires. Comparing all variants at once would hide them. */
function newlyRequired(coverage: Coverage, from: Side, to: Side, isRequest: boolean): Set<string> {
  const names = new Set<string>();
  if (from.view.variants.length < 2 && to.view.variants.length < 2) return names;
  for (const variant of from.view.variants) {
    if (successors(coverage, from.spec, to.spec, variant, to.view.variants).accepted) continue;
    const old = { spec: from.spec, schema: variant.schema };
    const possible = to.view.variants.filter(({ schema }) =>
      !coverage.disjoint(old, { spec: to.spec, schema }, { type: 'object', ignoreRequired: true }));
    from.spec.spend(possible.length * variant.required.size);
    const similar = possible.filter(({ named }) => variant.required.isSubsetOf(named));
    const matching = (ignoreUndeclared: boolean) => similar.filter(({ schema }) =>
      coverage.covers(old, { spec: to.spec, schema }, { type: 'object', ignoreRequired: true, ignoreUndeclared }));
    // A new response variant with other fields is an addition, but a request has to fit one of the variants.
    const partners = [matching(false), matching(true), similar, isRequest ? possible : []].find(({ length }) => length) ?? [];
    from.spec.spend(partners.reduce((sum, { required }) => sum + required.size + variant.required.size, 0));
    const missing = partners.map(({ required }) => required.difference(variant.required));
    const fewest = missing.reduce((least, { size }) => Math.min(least, size), Infinity);
    for (const fields of missing) if (fields.size === fewest) for (const name of fields) names.add(name);
  }
  return names;
}

/** Whether an exclusive union in one version refuses a body that the other version allows. */
function refusesOverlap(coverage: Coverage, from: Side, to: Side, isTagReported: boolean): boolean {
  const whole = { spec: from.spec, schema: from.schema };
  if (!to.view.exclusive.length || coverage.same(from, to)) return false;
  const types = ['null', 'boolean', 'number', 'string', 'array', 'object'];
  return to.view.exclusive.some(({ arms, path }) => arms.some((arm, index) => arms.slice(index + 1).some(rival => {
    const pair = [arm, rival].map(schema => ({ spec: to.spec, schema }));
    // Usually the whole pair has nothing in common, and checking each type takes longer.
    const isEmpty = coverage.disjoint(pair[0], pair[1]) || types.every(type =>
      coverage.disjoint(pair[0], pair[1], { type }) || pair.some(side => coverage.disjoint(side, whole, { type })));
    if (isEmpty) return false;
    // An alternative outside the union can still allow the body.
    if (path.some(branch => !branch.exclusive && someSibling(branch, schema => pair.some(side => coverage.covers(side, { spec: to.spec, schema })))))
      return false;
    // A field that tells the alternatives apart is compared on its own.
    const options = { also: whole, ignoreUndeclared: true, ignoreRequired: isTagReported || coverage.toldApart(pair[0], pair[1]) };
    return !from.view.exclusive.some(union => {
      const [first, second] = pair.map(side => union.arms.flatMap((schema, own) =>
        coverage.covers(side, { spec: from.spec, schema }, options) ? [own] : []));
      return first.some(own => second.some(other => own !== other)) && union.path.every(branch => everySibling(branch, schema =>
        pair.some(side => coverage.disjoint(side, { spec: from.spec, schema }))));
    });
  })));
}

type Group = [old: Variant[], current: Variant[]];

/** Split variants into the smallest groups that no pair of matching variants crosses. */
function groupsOf(spec: Specification, [old, current]: Group, matches: (old: Variant, current: Variant) => boolean): Group[] {
  let groups = current.map((variant): Group => [[], [variant]]);
  for (const variant of old) {
    spec.spend(groups.length);
    const { joined = [], apart = [] } = Object.groupBy(groups, ([, others]) =>
      others.some(other => matches(variant, other)) ? 'joined' : 'apart');
    spec.spend(joined.reduce((sum, [before, after]) => sum + before.length + after.length, 0));
    const merged: Group = [[...joined.flatMap(([before]) => before), variant], joined.flatMap(([, after]) => after)];
    groups = [...apart, merged];
  }
  return groups;
}

const isShared = ([old, current]: Group) => old.length > 0 && current.length > 0;

/**
 * The groups of variants that can allow the same object in both versions. When all variants are compared at once, a
 * change in one group hides behind the others.
 */
function matchingVariants({ before, after }: Contracts, coverage: Coverage, old: View, current: View): Group[] {
  const groups = groupsOf(before, [old.variants, current.variants], (one, two) =>
    !coverage.disjoint({ spec: before, schema: one.schema }, { spec: after, schema: two.schema }, { type: 'object' }));
  const shared = groups.filter(isShared);
  // A changed variant can share no object with its old self, but a field that all of these require can still pair them.
  const others = groups.filter(group => !isShared(group));
  const left: Group = [others.flatMap(([variants]) => variants), others.flatMap(([, variants]) => variants)];
  if (!isShared(left)) return shared;
  const [first, ...rest] = left.flat();
  const fieldIn = (spec: Specification, { schema }: Variant, name: string) => ({ spec, schema: fieldOf(spec, spec.shape(schema), name) ?? true });
  let best: Group[] = [];
  let unpaired = 0;
  for (const name of rest.reduce((names, { required }) => names.intersection(required), first.required)) {
    const found = groupsOf(before, left, (one, two) => !coverage.disjoint(fieldIn(before, one, name), fieldIn(after, two, name)));
    const pairs = found.filter(isShared);
    const remaining = found.length - pairs.length;
    // The field that tells the most groups apart is the likeliest to name them.
    if (pairs.length < best.length || (pairs.length === best.length && remaining >= unpaired)) continue;
    [best, unpaired] = [pairs, remaining];
  }
  return [...shared, ...(best.length ? best : [left])];
}

const anyOfThese = (spec: Specification, variants: Variant[]) => spec.combine('anyOf', variants.map(({ schema }) => schema));

/** What the objects of a view can hold. */
const objectsOnly = (view: View): View => ({ ...view, types: new Set(['object']), open: new Set(['object']), values: new Set() });

/** Visit each pair of matching schemas once, at the shallowest place that uses it. */
function compareSchemas(
  contracts: Contracts, schemas: [before: unknown, after: unknown], hidden: 'readOnly' | 'writeOnly',
  compare: (before: Side, after: Side, at: Place | undefined, isTagReported: boolean) => void,
) {
  const { before, after } = contracts;
  const coverage = contracts.coverage[hidden];
  const isRequest = hidden === 'readOnly';
  const seen = new Set<string>();
  // A part is a group of variants from a schema that is also compared as a whole, which covers its other types.
  const queue: { schemas: [unknown, unknown]; at?: Place; isPart: boolean }[] = [{ schemas, isPart: false }];
  for (const { schemas: [old, current], at, isPart } of queue) {
    const key = `${isPart} ${before.id(before.shape(old))} ${after.id(after.shape(current))}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let oldView = viewOf(before, old, hidden);
    let view = viewOf(after, current, hidden);
    // A view can be used many times, and each comparison goes through all of it.
    for (const [spec, { size }] of [[before, oldView], [after, view]] as const) {
      spec.visit();
      spec.spend(size);
    }
    if (isPart) [oldView, view] = [objectsOnly(oldView), objectsOnly(view)];
    const sides = (): [Side, Side] => [{ spec: before, schema: old, view: oldView }, { spec: after, schema: current, view }];
    // A response has to keep the old promise, so there the new version is checked against the old one.
    const [from, to] = isRequest ? sides() : sides().reverse();
    const tag = tagOf(oldView) ?? tagOf(view);
    // An unchanged schema breaks nothing, and proving that for a long union takes time.
    const isChanged = !coverage.same(from, to);
    let isTagReported = false;
    let isSplit = false;
    if (tag !== undefined) {
      const pairs = [...tagGroups(contracts, oldView, view, tag), undefined]
        .map((values): [unknown, unknown] => [variantsFor(before, oldView, tag, values), variantsFor(after, view, tag, values)])
        .filter(pair => !pair.includes(undefined));
      for (const pair of pairs) queue.push({ schemas: pair, at, isPart });
      // Together the variants would hide a change to one of them, so compare only the tag here.
      if (pairs.length) {
        isSplit = true;
        isTagReported = isChanged && needsTag(coverage, from, to, tag, isRequest);
        oldView = onlyField(oldView, tag);
        view = onlyField(view, tag);
        // The field is required across all variants only when each requires it, and the pairs above always include it.
        if (isTagReported) (isRequest ? view : oldView).required.add(tag);
      }
    }
    if (!isSplit && isChanged) {
      const names = newlyRequired(coverage, from, to, isRequest);
      if (isRequest) view = { ...view, required: view.required.union(names) };
      else oldView = { ...oldView, required: oldView.required.union(names) };
      const groups = oldView.variants.length < 2 && view.variants.length < 2 ? [] : matchingVariants(contracts, coverage, oldView, view);
      // A group with every variant is the comparison that is already under way.
      for (const [first, second] of groups) {
        if (first.length === oldView.variants.length && second.length === view.variants.length) continue;
        queue.push({ schemas: [anyOfThese(before, first), anyOfThese(after, second)], at, isPart: true });
      }
    }
    compare(...sides(), at, isTagReported);
    // An open request object says the same with or without additionalProperties, so only the new version decides whether
    // naming a field limits it. Beside that keyword it does, and otherwise the field is an ordinary addition.
    const isLimited = isRequest ? view.variants.some(({ schema }) => after.shape(schema).others !== undefined) : undefined;
    const others = inside(at, '/*');
    const covered: typeof queue = [];
    for (const name of new Set([...oldView.properties.keys(), ...view.properties.keys()])) {
      // A response field that lost its name is already reported as removed.
      if (hidden === 'writeOnly' && !view.properties.has(name)) continue;
      // When both versions name the field, a change to the dictionary beside it is reported once, on its own.
      const fields: [unknown, unknown] = oldView.properties.has(name) && view.properties.has(name)
        ? [oldView.properties.get(name), view.properties.get(name)]
        : [fieldSchema(before, oldView, name, isLimited), fieldSchema(after, view, name)];
      if (fields.includes(undefined)) continue;
      const place = field(before, at, name);
      // Only the dictionaries that limit this field can have changed it when its own schema is the same.
      const isCovered = oldView.unlimited.has(name) && view.unlimited.has(name) && coverage.same(
        { spec: before, schema: oldView.unlimited.get(name) }, { spec: after, schema: view.unlimited.get(name) });
      if (isCovered) covered.push({ schemas: fields, at: { ...place, coveredBy: place.coveredBy ?? others }, isPart: false });
      else queue.push({ schemas: fields, at: place, isPart: false });
    }
    // An old body of any type could also be an array or a dictionary. A new one is reported as a whole.
    const bothAllow = (type: string) => (!oldView.types || oldView.types.has(type)) && view.types?.has(type);
    if (bothAllow('array')) queue.push({ schemas: [oldView.items, view.items], at: inside(at, '/*'), isPart: false });
    if (bothAllow('object') && oldView.others !== undefined && view.others !== undefined)
      queue.push({ schemas: [oldView.others, view.others], at: others, isPart: false });
    // The dictionary has to come first, so that its changes are known.
    for (const item of covered) queue.push(item);
  }
}

/** Whether the first allows a type or listed value that the second does not. */
function exceeds(first: View, second: View) {
  if (!second.open) return false;
  if (!first.open || ![...first.open].every(type => allowsTypeIn(second.open, type))) return true;
  return [...first.values].some(value => !allowsValue(second, value));
}

function overlaps({ types: first }: View, { types: second }: View) {
  if (!first || !second) return true;
  return [...first].some(type => allowsTypeIn(second, type)) || [...second].some(type => allowsTypeIn(first, type));
}

function compareTypes(
  coverage: Coverage, before: Side, after: Side, isTagReported: boolean, report: (kind: ContractBreakingChange['kind']) => void,
) {
  // Without a documented type, a consumer had no guarantee to lose.
  if (!before.view.types?.size) return;
  if (!overlaps(before.view, after.view)) return report('response-type-changed');
  if (exceeds(before.view, after.view) || refusesOverlap(coverage, before, after, isTagReported)) report('response-type-narrowed');
  if (exceeds(after.view, before.view) || refusesOverlap(coverage, after, before, isTagReported)) report('response-type-widened');
}

function responseFor(responses: Node, status: string): unknown {
  const key = [status, `${status[0]}XX`, 'default'].find(name => Object.hasOwn(responses, name));
  return key && responses[key];
}

/** Refuse a malformed response even when the other version has none to compare it with. */
function checkResponses(spec: Specification) {
  for (const { operation } of spec.operations) {
    const responses = nodeOf(operation.responses);
    spec.spend(sizeOf(responses));
    for (const [status, response] of Object.entries(responses)) if (!status.startsWith('x-')) spec.resolve(response);
  }
}

function compareResponses(contracts: Contracts, before: Operation, after: Operation, report: Report) {
  const documented = nodeOf(before.operation.responses);
  const current = nodeOf(after.operation.responses);
  contracts.before.spend(sizeOf(documented) + sizeOf(current));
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
    const oldSchemas = jsonSchemasOf(contracts.before, contracts.before.resolve(old));
    const schemas = jsonSchemasOf(contracts.after, contracts.after.resolve(response));
    for (const [type, oldSchema] of oldSchemas) {
      const start = oldSchemas.size > 1 ? `${status} ${type}` : status;
      if (schemas.has(type)) compareBodies(contracts, [oldSchema, schemas.get(type)], start, report);
      else if (success) report('response-removed', start);
    }
  }
}

function compareBodies(contracts: Contracts, schemas: [before: unknown, after: unknown], start: string, report: Report) {
  compareSchemas(contracts, schemas, 'writeOnly', (before, after, at, isTagReported) => {
    compareTypes(contracts.coverage.writeOnly, before, after, isTagReported, kind => report(kind, start, at));
    const [old, view] = [before.view, after.view];
    if (!view.types?.has('object')) return;
    // A closed object has no dictionary to compare. One that was open promised nothing about its other fields.
    if (old.others !== undefined && view.others === undefined && viewOf(before.spec, old.others, 'writeOnly').types?.size)
      report('response-type-narrowed', start, inside(at, '/*'));
    const fieldAt = (name: string) => field(contracts.before, at, name);
    for (const name of old.properties.keys()) {
      if (!view.properties.has(name)) report('response-field-removed', start, fieldAt(name));
      else if (old.required.has(name) && !view.required.has(name)) report('response-field-optional', start, fieldAt(name));
    }
  });
}

function compareRequests(contracts: Contracts, before: Operation, after: Operation, report: Report) {
  const known = parametersOf(contracts.before, before);
  for (const [key, { in: position, name, required }] of parametersOf(contracts.after, after)) {
    // A path value is part of the address, so its name can change.
    if (position === 'path' || required !== true || known.get(key)?.required === true) continue;
    report('request-field-required', `${contracts.after.label(position)} parameter ${contracts.after.label(name)}`);
  }

  const bodyOf = (spec: Specification, { requestBody = {} }: Node) => spec.resolve(requestBody);
  const oldBody = bodyOf(contracts.before, before.operation);
  const body = bodyOf(contracts.after, after.operation);
  if (body.required === true && oldBody.required !== true) report('request-field-required', 'body');
  const schemas = jsonSchemasOf(contracts.after, body);
  const oldSchemas = jsonSchemasOf(contracts.before, oldBody);
  for (const [type, oldSchema] of oldSchemas) {
    if (!schemas.has(type)) continue;
    const start = oldSchemas.size > 1 ? `body ${type}` : 'body';
    compareSchemas(contracts, [oldSchema, schemas.get(type)], 'readOnly', ({ view: old }, { view }, at) => {
      for (const name of view.required) if (!old.required.has(name))
        report('request-field-required', start, field(contracts.before, at, name));
    });
  }
}

async function dependentsOf(spec: Specification, { method, route }: Operation, graph: Pick<GraphStore, 'queryDependents'>) {
  const { root } = spec;
  // The indexer reads every server again and writes one key for each.
  const servers = listOf(root.servers);
  spec.spendOutput(servers.length, servers.length * route.length);
  for (const server of servers) spec.spendOutput(0, spec.label(nodeOf(server).url).length);
  // The indexer decides how an endpoint is named in the graph.
  const { edges } = indexOpenApi('openapi', { servers: root.servers, paths: { [route]: { [method.toLowerCase()]: {} } } });
  const found = new Map<string, GraphDependent>();
  for (const { from } of edges) {
    spec.spend(queryCost);
    // A few entities can depend on each other in very many ways, so count what the query reads as well as what it returns.
    const dependents = await graph.queryDependents(from, length => {
      spec.spend(1);
      spec.spendText(length);
    });
    for (const dependent of dependents) {
      spec.spendOutput(1, dependent.key.length);
      const key = JSON.stringify([dependent.kind, dependent.key]);
      if (dependent.confidence === 'verified' || !found.has(key)) found.set(key, dependent);
    }
  }
  return [...found.values()];
}

/** The method and path as a comparison may show them. */
function endpointName(spec: Specification, { method, route }: Operation): string {
  spendScenario(spec, route);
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
function checkLocation(spec: Specification, location: string) {
  // Some checks only recognize a whole name, so check each one without the text around it.
  const [, parameter, pointer = ''] = /^(?:\S+ parameter (.*)|\S+ (?:[^\s/]\S* )?\/(.*))$/s.exec(location) ?? [];
  const names = parameter === undefined ? pointer.split('/').map(name => name.replaceAll('~1', '/').replaceAll('~0', '~')) : [parameter];
  spec.spendOutput(names.length);
  for (const text of [location, ...names]) checkSecrets(text, ['Specification']);
}

/**
 * List the changes that can break a consumer of the old specification. The graph must still describe the old one,
 * because indexing the new file removes the links to its deleted endpoints.
 */
export async function diffOpenApiContracts(
  before: string, after: string, graph?: Pick<GraphStore, 'queryDependents'>,
): Promise<ContractBreakingChange[]> {
  const contracts: Contracts = {
    before: new Specification(before), after: new Specification(after),
    coverage: { readOnly: new Coverage('readOnly'), writeOnly: new Coverage('writeOnly') },
  };
  for (const spec of [contracts.before, contracts.after]) checkResponses(spec);
  // Renaming a path parameter does not change the address.
  const address = (spec: Specification, { method, route }: Operation) => {
    spec.spendText(route.length);
    return `${method} ${route.replace(/\{[^{}]*\}/g, '{}')}`;
  };
  const current = new Map(contracts.after.operations.map(operation => [address(contracts.after, operation), operation]));
  const changes: ContractBreakingChange[] = [];
  for (const operation of contracts.before.operations) {
    const reported = new Set<string>();
    const found: Omit<ContractBreakingChange, 'dependents'>[] = [];
    let endpoint: string | undefined;
    const report: Report = (kind, start, at) => {
      const location = start === undefined ? undefined : locationOf(contracts.before, start, at);
      // Several variants of a body can have the same change.
      const change = `${kind} ${location}`;
      if (reported.has(change)) return;
      reported.add(change);
      if (at?.coveredBy && reported.has(`${kind} ${locationOf(contracts.before, start, at.coveredBy)}`)) return;
      if (location) checkLocation(contracts.before, location);
      endpoint ??= endpointName(contracts.before, operation);
      // Each change repeats the address when the list is written out.
      contracts.before.spendOutput(1, endpoint.length);
      found.push({ kind, severity: severities[kind], endpoint, ...(location && { location }) });
    };
    const match = current.get(address(contracts.before, operation));
    if (match) {
      compareRequests(contracts, operation, match, report);
      compareResponses(contracts, operation, match, report);
    } else report('endpoint-removed');
    if (!found.length) continue;
    const dependents = graph ? await dependentsOf(contracts.before, operation, graph) : [];
    // Each change repeats the dependents too.
    contracts.before.spendOutput(found.length * dependents.length, found.length * dependents.reduce((sum, { key }) => sum + key.length, 0));
    for (const change of found) changes.push({ ...change, dependents });
  }
  return changes;
}

// A specification is untrusted data. Nothing here opens a file or a network connection.
import { isDeepStrictEqual } from 'node:util';
import { maxNesting, parseYamlText } from './openapi-yaml.js';

export { maxNesting };

export type Node = Record<string, unknown>;
// One schema with its references followed and its allOf members merged.
// Types and listed values are always arrays here, and an empty one means that no value is allowed.
export type Shape = {
  properties: Map<string, unknown>;
  required: Set<string>;
  // The schema of the fields that no member names, or false when they are refused. Undefined when no member limits them.
  others: unknown;
  // Each additionalProperties of a member, with the names it leaves alone. Members beside it can name more.
  dictionaries: { schema: unknown; named: Set<string>; patterned: boolean }[];
  unions: Node[];
  constraints: Node;
};
export type Operation = { method: string; route: string; item: Node; operation: Node };

export const maxBytes = 2 * 1024 * 1024;
// References can expand a small file without end, so count the schemas visited too.
export const maxVisits = 200_000;
// One visit can handle many names, values or members, so count those as well.
const maxWork = 5_000_000;
// A schema is copied and read this many times when it is merged.
const passesPerMember = 4;
// Handling text is much faster than handling separate items.
export const charactersPerItem = 16;
// Comparing two texts is faster still, but one text can be compared very many times.
export const comparedPerItem = 256;
// What a draft or a change contains is copied, validated and screened several times.
const outputCost = 4;

const methods = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'];
export const formats = ['email', 'uri', 'uuid', 'date-time', 'date', 'time', 'ipv4', 'ipv6'];
const annotations = new Set([
  'title', 'description', 'default', 'example', 'examples', 'deprecated', 'readOnly', 'writeOnly', 'xml', 'externalDocs',
  'discriminator', 'contentMediaType', 'contentEncoding', 'contentSchema', '$comment', '$schema', '$id', '$anchor', '$defs',
]);

// How two values of a limit are merged.
const tightest = new Map([
  ['minimum', Math.max], ['exclusiveMinimum', Math.max], ['maximum', Math.min], ['exclusiveMaximum', Math.min],
]);

export const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isAnnotation = (key: string) => annotations.has(key) || key.startsWith('x-');
// These two change which fields a body must have. Other annotations never affect a check.
const isNote = (key: string) => isAnnotation(key) && key !== 'readOnly' && key !== 'writeOnly';
export const isPrimitive = (value: unknown) => value === null || typeof value !== 'object';
export const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
export const isNumber = (value: unknown): value is number => typeof value === 'number';

export function tooLarge(): never {
  throw new Error('The specification is too large when its references are followed.');
}

export function invalid(): never {
  throw new Error('The file is not a valid OpenAPI specification.');
}

// Only a missing section counts as empty. A null one is malformed.
export function nodeOf(value: unknown = {}): Node {
  return isNode(value) ? value : invalid();
}

export function listOf(value: unknown = []): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

export function jsonType(value: unknown) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isInteger(value) ? 'integer' : typeof value;
}

export const allowsType = (types: unknown[], type: unknown) => types.includes(type) || (type === 'integer' && types.includes('number'));

/** The same check for a union, which can name very many types. */
export const allowsTypeIn = (types: Set<unknown>, type: unknown) => types.has(type) || (type === 'integer' && types.has('number'));

export function commonTypes(first: unknown[], second: unknown[]) {
  return [...new Set([...first.filter(type => allowsType(second, type)), ...second.filter(type => allowsType(first, type))])];
}

const sizes = new WeakMap<object, number>();

/** The number of names or items, counted once so that a caller can spend it before going through them again. */
export function sizeOf(value: unknown): number {
  if (isPrimitive(value)) return 0;
  if (Array.isArray(value)) return value.length;
  const node = value as object;
  if (!sizes.has(node)) sizes.set(node, Object.keys(node).length);
  return sizes.get(node);
}

/** The engine keeps one copy of each property name, so comparing two of these never reads a long one again. */
const asName = (text: string) => Object.keys({ [text]: true })[0];

/** Add a value to the list under this name, without copying a list that grows. */
export function addTo<Value>(lists: Map<string, Value[]>, name: string, value: Value) {
  const list = lists.get(name);
  if (list) list.push(value);
  else lists.set(name, [value]);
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

function parseDocument(source: string, spend: (count: number) => void): unknown {
  if (typeof source !== 'string') throw new Error('The specification must be text.');
  if (Buffer.byteLength(source) > maxBytes) throw new Error('The specification is larger than 2 MiB.');
  const text = source.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    // YAML can also start with a brace, so try it next.
  }
  return parseYamlText(text, spend);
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

type Alternatives = { keyword: string; schemas: unknown[] };

export class Specification {
  readonly root: Node;
  readonly operations: Operation[];
  readonly #shapes = new Map<unknown, Shape>();
  readonly #ids = new Map<unknown, number>();
  readonly #combined = new Map<string, Node>();
  readonly #alternatives = new Map<Shape, Alternatives | undefined>();
  readonly #targets = new Map<string, unknown>();
  // Many schemas can list the same value, which can be long.
  readonly #texts = new Map<unknown, string>();
  readonly #written = new Map<string, string>();
  readonly #labels = new Map<unknown, string>();
  readonly #parsed = new Map<string, unknown>();
  readonly #listed = new Map<unknown[], Set<string>>();
  readonly #equal = new Map<string, boolean>();
  // OpenAPI 3.0 ignores everything beside a reference.
  readonly #isVersion30: boolean;
  #visits = 0;
  #work = 0;

  constructor(source: string) {
    const document = parseDocument(source, count => this.spend(count));
    const version = isNode(document) ? this.label(document.openapi) : '';
    if (!isNode(document) || !/^3(?:\.|$)/.test(version))
      throw new Error('Only OpenAPI 3.x specifications are supported.');
    checkDocument(document);
    this.root = document;
    this.#isVersion30 = /^3(?:\.0|$)/.test(version);
    this.operations = Object.entries(nodeOf(document.paths)).filter(([route]) => route.startsWith('/'))
      .flatMap(([route, value]) => {
        const item = this.resolve(value);
        this.spend(methods.length);
        return methods.filter(method => Object.hasOwn(item, method))
          .map(method => ({ method: method.toUpperCase(), route, item, operation: nodeOf(item[method]) }));
      });
  }

  visit() {
    if (++this.#visits > maxVisits) tooLarge();
  }

  /** Count work that grows with the size of what is handled. */
  spend(count: number) {
    if ((this.#work += count) > maxWork) tooLarge();
  }

  /** Count reading or writing this many characters. */
  spendText(length: number) {
    this.spend(length / charactersPerItem);
  }

  /** Count items and characters that go into a draft or a change. */
  spendOutput(items: number, characters = 0) {
    this.spend(outputCost * items);
    this.spendText(outputCost * characters);
  }

  /** Count a text that goes into a draft or a change, as JSON writes it. A character can take six there. */
  spendWritten(text: string) {
    this.spendOutput(1, this.text(text).length);
  }

  /** Count everything inside a value. YAML can repeat a part many times, or put a value inside itself. */
  #spendValue(root: unknown) {
    const left = [root];
    while (left.length) {
      const value = left.pop();
      if (typeof value === 'string') this.spendText(value.length);
      if (isPrimitive(value)) continue;
      this.spend(sizeOf(value));
      for (const [name, child] of Object.entries(value)) {
        this.spendText(name.length);
        left.push(child);
      }
    }
  }

  /** Count comparing a text with an equal one, which reads both to the end. */
  #spendComparison(value: unknown) {
    if (typeof value === 'string') this.spend(value.length / comparedPerItem);
  }

  /** The JSON text of a value, written once. */
  text(value: unknown): string {
    this.#spendComparison(value);
    if (!this.#texts.has(value)) {
      this.#spendValue(value);
      const text = JSON.stringify(value);
      // Equal texts share one string, so comparing them does not read them again.
      if (!this.#written.has(text)) this.#written.set(text, text);
      this.#texts.set(value, this.#written.get(text));
    }
    return this.#texts.get(value);
  }

  /** A value that should be text, such as a name. A malformed one can be a long list. */
  label(value: unknown): string {
    if (isPrimitive(value)) return String(value);
    if (!this.#labels.has(value)) {
      this.#spendValue(value);
      this.#labels.set(value, String(value));
    }
    return this.#labels.get(value);
  }

  /** The JSON texts of an enum, which every schema that lists it shares. */
  listed(values: unknown[]): Set<string> {
    if (!this.#listed.has(values)) {
      this.spend(values.length);
      this.#listed.set(values, new Set(values.map(value => this.text(value))));
    }
    return this.#listed.get(values);
  }

  #commonValues(first: unknown[], second: unknown[]) {
    this.spend(first.length + second.length);
    const known = new Set(second.map(value => this.text(value)));
    return first.filter(value => known.has(this.text(value)));
  }

  #isEqual(first: unknown, second: unknown): boolean {
    // Two equal texts are read to the end.
    if (typeof first === 'string' && typeof second === 'string') this.spend(Math.min(first.length, second.length) / comparedPerItem);
    if (first === second) return true;
    if (isPrimitive(first) || isPrimitive(second)) return isDeepStrictEqual(first, second);
    const key = `${this.id(first)} ${this.id(second)}`;
    if (!this.#equal.has(key)) {
      // A small value can be compared with very many long ones.
      for (const value of [first, second]) this.#spendValue(value);
      this.#equal.set(key, isDeepStrictEqual(first, second));
    }
    return this.#equal.get(key);
  }

  #parse(text: string): unknown {
    if (!this.#parsed.has(text)) {
      this.spendText(text.length);
      this.#parsed.set(text, JSON.parse(text));
    }
    return this.#parsed.get(text);
  }

  id(value: unknown): number {
    if (!this.#ids.has(value)) this.#ids.set(value, this.#ids.size);
    return this.#ids.get(value);
  }

  target(ref: string): unknown {
    this.spend(ref.length / comparedPerItem);
    if (!this.#targets.has(ref)) this.#targets.set(ref, this.#find(ref));
    return this.#targets.get(ref);
  }

  #find(ref: string): unknown {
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
      this.spend(1);
      value = this.target(value.$ref as string);
    }
    return value;
  }

  /** Join schemas into one. The same schemas give the same object, so a recursive schema still repeats. */
  combine(keyword: 'allOf' | 'anyOf', schemas: unknown[]): unknown {
    this.spend(schemas.length);
    const unique = [...new Set(schemas)];
    if (unique.length === 1) return unique[0];
    const key = [keyword, ...unique.map(schema => this.id(schema))].join();
    if (!this.#combined.has(key)) this.#combined.set(key, { [keyword]: unique });
    return this.#combined.get(key);
  }

  #isAlias(node: Node) {
    if (typeof node.$ref !== 'string') return false;
    if (this.#isVersion30) return true;
    // Many references can lead to one alias with a long list of notes.
    this.spend(sizeOf(node));
    return Object.keys(node).every(key => key === '$ref' || isNote(key));
  }

  /** An object whose field is present with one of these JSON values. */
  tagged(name: string, values: string[]): Node {
    this.spend(values.length);
    for (const value of values) this.#spendComparison(value);
    const key = ['tagged', name, ...values].map(part => this.id(part)).join();
    if (!this.#combined.has(key)) {
      const property = { enum: values.map(value => this.#parse(value)) };
      this.#combined.set(key, { properties: Object.fromEntries([[name, property]]), required: [name] });
    }
    return this.#combined.get(key);
  }

  shape(reference: unknown): Shape {
    if (this.#shapes.has(reference)) return this.#shapes.get(reference);
    const schema = this.#follow(reference, node => this.#isAlias(node));
    const known = this.#shapes.get(schema);
    if (known) {
      // Following a long chain once is enough.
      this.#shapes.set(reference, known);
      return known;
    }
    const members = new Set([schema]);
    const parts: Node[] = [];
    // Members added inside the loop are visited too.
    for (const member of members) {
      this.visit();
      if (member === true) continue;
      this.spend(passesPerMember * sizeOf(member));
      const { $ref, allOf, ...rest } = member === false ? { not: {} } : nodeOf(member);
      if (typeof $ref === 'string') {
        members.add(this.target($ref));
        if (this.#isAlias(member as Node)) continue;
      }
      // A long list can repeat one member, which is visited only once.
      this.spend(listOf(allOf).length);
      for (const part of listOf(allOf)) members.add(part);
      if (!Object.keys(rest).every(isNote)) parts.push(rest);
    }
    const shape = this.#merge(parts);
    for (const key of [schema, reference]) this.#shapes.set(key, shape);
    return shape;
  }

  #merge(parts: Node[]): Shape {
    const properties = new Map<string, unknown[]>();
    const required = new Set<string>();
    const items: unknown[] = [];
    const unions: Node[] = [];
    const others: unknown[] = [];
    const dictionaries: Shape['dictionaries'] = [];
    let types: unknown[] | undefined;
    let values: unknown[] | undefined;
    // Without a prototype, a key such as __proto__ is only a key.
    const constraints: Node = Object.create(null);
    for (const { nullable, ...part } of parts.map(withNumericLimits)) {
      this.spend([part.properties, part.required, part.enum].reduce<number>((sum, value) => sum + sizeOf(value), 0));
      if (part.additionalProperties !== undefined) {
        others.push(part.additionalProperties);
        dictionaries.push({
          schema: part.additionalProperties, named: new Set(Object.keys(nodeOf(part.properties))), patterned: part.patternProperties !== undefined,
        });
      }
      const extra = nullable === true ? [null] : [];
      if (nullable === true && part.type === undefined) constraints.nullable = true;
      for (const [key, value] of Object.entries(part)) {
        switch (key) {
          case 'properties':
            for (const [name, property] of Object.entries(nodeOf(value))) addTo(properties, name, property);
            break;
          case 'required':
            for (const name of listOf(value)) {
              this.#spendComparison(name);
              required.add(asName(typeof name === 'string' ? name : this.text(name)));
            }
            break;
          case 'type': {
            const allowed = [value, ...extra.map(jsonType)].flat();
            // JSON Schema has seven types, and comparing endless lists would be slow.
            if (allowed.length > 8) invalid();
            allowed.forEach((type, index) => {
              this.#spendComparison(type);
              if (typeof type === 'string') allowed[index] = asName(type);
            });
            types = types ? commonTypes(types, allowed) : allowed;
            break;
          }
          case 'enum': case 'const': {
            const allowed = [...key === 'enum' ? listOf(value) : [value], ...extra];
            values = values ? this.#commonValues(values, allowed) : allowed;
            break;
          }
          case 'items': items.push(value); break;
          // Members merged earlier have already lost a constraint.
          case 'conflict': constraints.conflict = true; break;
          case 'anyOf': case 'oneOf': unions.push({ [key]: listOf(value) }); break;
          default:
            if (isAnnotation(key)) constraints[key] ||= value;
            else if (tightest.has(key) && isNumber(value) && isNumber(constraints[key]))
              constraints[key] = tightest.get(key)(constraints[key], value);
            else if (constraints[key] === undefined) constraints[key] = value;
            // Keep the first value, which is still true of the merged schema, and mark the other as left out.
            else if (!this.#isEqual(constraints[key], value)) constraints.conflict = true;
        }
      }
    }
    dropImpliedLimits(constraints);
    // This keyword sees only the properties beside it, so merged properties would change its meaning.
    if (parts.length > 1 && (constraints.additionalProperties ?? true) !== true) {
      delete constraints.additionalProperties;
      constraints.conflict ??= 'dictionaries';
    }
    if (types) constraints.type = types;
    if (values) constraints.enum = types ? values.filter(value => allowsType(types, jsonType(value))) : values;
    if (items.length) constraints.items = this.combine('allOf', items);
    return {
      properties: new Map(Array.from(properties, ([name, schemas]) => [name, this.combine('allOf', schemas)])),
      required, unions, constraints, dictionaries,
      others: others.includes(false) ? false : others.length ? this.combine('allOf', others) : undefined,
    };
  }

  /** The possible alternatives of the first anyOf or oneOf, each including the constraints beside it. */
  alternatives(shape: Shape): Alternatives | undefined {
    if (!this.#alternatives.has(shape)) this.#alternatives.set(shape, this.#split(shape));
    return this.#alternatives.get(shape);
  }

  #split({ properties, required, others: additionalProperties, unions, constraints }: Shape): Alternatives | undefined {
    if (!unions.length) return;
    const [union, ...others] = unions;
    const [[keyword, options]] = Object.entries(union);
    // The whole schema is nullable, not each alternative.
    const { nullable, ...rest } = constraints;
    const beside = properties.size || required.size || others.length || Object.keys(rest).some(key => !isAnnotation(key));
    if (!beside) return { keyword, schemas: listOf(options) };
    this.spend(properties.size + required.size + Object.keys(rest).length);
    const common = {
      ...rest, properties: Object.fromEntries(properties), required: [...required],
      ...(additionalProperties === undefined ? {} : { additionalProperties }),
    };
    this.spend(listOf(options).length * (1 + others.length));
    const schemas = listOf(options).map(option => this.combine('allOf', [common, option, ...others]));
    return { keyword, schemas: schemas.filter(schema => !isImpossible(this.shape(schema))) };
  }
}

export const isImpossible = ({ constraints }: Shape) => [constraints.type, constraints.enum].some(allowed => Array.isArray(allowed) && !allowed.length);

export function typesOf({ properties, required, constraints: { type, items, additionalProperties } }: Shape): unknown[] {
  if (type !== undefined) return listOf(type);
  // Authors often leave out the type beside these keywords.
  if (properties.size || required.size || additionalProperties !== undefined) return ['object'];
  return items === undefined ? [] : ['array'];
}

import {
  type Shape, type Specification, allowsType, charactersPerItem, comparedPerItem, commonTypes, formats, isAnnotation, isImpossible, isNode, isNumber,
  isPrimitive, jsonType, listOf, maxNesting, sizeOf, tooLarge, typesOf,
} from './openapi-spec.js';

/** A schema in one of the compared versions. */
export type Located = { spec: Specification; schema: unknown };
/** A place among the alternatives of a union. An exclusive one refuses what another alternative allows too. */
export type Branch = { arms: unknown[]; own: number; exclusive: boolean };
type Options = {
  // Consider only values of this type.
  type?: string;
  // Consider only objects without this field.
  absent?: string;
  // The first schema is one of these branches, so it holds no value that an exclusive union refuses.
  within?: { spec: Specification; path: Branch[] };
  // Consider only values that this schema allows as well.
  also?: Located;
  // Do not count a field that only the second schema requires, or that the first one never describes.
  ignoreRequired?: boolean;
  ignoreUndeclared?: boolean;
};

// Every item that a proof handles counts, and the proof itself takes about as long as this many items.
const proofSteps = 8;
const maxSteps = 1_000_000 * proofSteps;
const everyType = ['null', 'boolean', 'number', 'string', 'array', 'object'];
// A keyword outside its own type has no effect, and one that is not listed can affect any type.
const keywords: Record<string, string[]> = {
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  string: ['minLength', 'maxLength'],
  array: ['items', 'minItems', 'maxItems', 'uniqueItems'],
  object: ['additionalProperties'],
};
const general = new Set(['type', 'enum', 'nullable']);
// No text has two of these formats. A URI could also look like an address.
const distinctFormats = formats.filter(format => format !== 'uri');

const isNullable = ({ constraints }: Shape) => constraints.nullable === true;
const baseType = (type: unknown) => type === 'integer' ? 'number' : String(type);

/** The types that a schema without a union allows, each named once. */
function ownTypes(shape: Shape, only?: string): string[] {
  const own = typesOf(shape);
  const all = own.length ? [...own, ...(isNullable(shape) ? ['null'] : [])] : everyType;
  const types = new Set(only ? commonTypes(all, [only]) : all);
  if (types.has('number')) types.delete('integer');
  // A malformed type can be a long list, which is not worth writing out.
  return [...types].map(type => isPrimitive(type) ? String(type) : 'unsupported');
}

/** Whether this holds for each of the other alternatives. A copy of them would cost time that no step counts. */
export const everySibling = ({ arms, own }: Branch, holds: (schema: unknown) => boolean) =>
  arms.every((schema, index) => index === own || holds(schema));
export const someSibling = (branch: Branch, holds: (schema: unknown) => boolean) => !everySibling(branch, schema => !holds(schema));

/** Whether a schema without a union allows no value at all, as false does. */
export const isRefused = (shape: Shape) => {
  const { not } = shape.constraints;
  return isImpossible(shape) || not === true || (isNode(not) && !sizeOf(not));
};

/** What a schema says about a field, or undefined when it says nothing. */
export function fieldOf(spec: Specification, { properties, dictionaries }: Shape, name?: string): unknown {
  const schemas = dictionaries.filter(({ named, patterned }) => !patterned && !named.has(name)).map(({ schema }) => schema);
  if (properties.has(name)) schemas.unshift(properties.get(name));
  if (schemas.includes(false)) return false;
  return schemas.length ? spec.combine('allOf', schemas) : undefined;
}

function bounds({ minimum, exclusiveMinimum, maximum, exclusiveMaximum }: Shape['constraints']) {
  const pick = (inclusive: unknown, exclusive: unknown, fallback: number) =>
    isNumber(exclusive) ? { at: exclusive, open: true } : { at: isNumber(inclusive) ? inclusive : fallback, open: false };
  return { low: pick(minimum, exclusiveMinimum, -Infinity), high: pick(maximum, exclusiveMaximum, Infinity) };
}

const numberOr = (value: unknown, fallback: number) => isNumber(value) ? value : fallback;

/**
 * Proves how two schemas relate. A false answer only means that there is no proof, so a comparison reports the change.
 * Visible fields are those that a body of this direction can hold.
 */
export class Coverage {
  readonly #hidden: 'readOnly' | 'writeOnly';
  readonly #sides = new Map<unknown, number>();
  readonly #covered = new Map<string, boolean>();
  readonly #apart = new Map<string, boolean>();
  readonly #equal = new Map<string, boolean>();
  // What is known about one schema or value, so that each comparison does not work it out again.
  readonly #refused = new Map<Shape, boolean>();
  readonly #needed = new Map<Shape, Set<string>>();
  readonly #lengths = new Map<string, number>();
  readonly #listed = new Map<unknown, Set<unknown>>();
  readonly #tokens = new Map<unknown, unknown>();
  readonly #written = new Map<string, unknown>();
  // The positive answers so far. Those found after an assumption that fails may depend on it.
  readonly #proven: string[] = [];
  #steps = 0;
  #depth = 0;

  constructor(hidden: 'readOnly' | 'writeOnly') {
    this.#hidden = hidden;
  }

  /** Count a proof, or the items that an operation handles, because one schema can hold very many. */
  #step(count = proofSteps) {
    if ((this.#steps += count) > maxSteps) tooLarge();
  }

  /** Count reading or writing a text. */
  #stepText(text: string) {
    this.#step(text.length / charactersPerItem);
  }

  #id(value: unknown) {
    if (typeof value === 'string') this.#step(value.length / comparedPerItem);
    if (!this.#sides.has(value)) this.#sides.set(value, this.#sides.size);
    return this.#sides.get(value);
  }

  /** Whether two values that are not objects are the same. Two equal texts are read to the end. */
  #isIdentical(first: unknown, second: unknown) {
    if (typeof first === 'string' && typeof second === 'string') this.#step(Math.min(first.length, second.length) / comparedPerItem);
    return first === second;
  }

  /** Something that only equal JSON values share. */
  #token(value: unknown): unknown {
    if (isPrimitive(value)) return value;
    if (this.#tokens.has(value)) return this.#tokens.get(value);
    // YAML can write a value that contains itself, which equals nothing else.
    this.#tokens.set(value, value);
    this.#step(sizeOf(value));
    const entries = Object.entries(value);
    // Merged maps can repeat a long name that the file holds once.
    for (const [name] of entries) this.#stepText(name);
    // The order of names means nothing in an object, and a list is already in order.
    if (!Array.isArray(value)) entries.sort(([one], [two]) => one < two ? -1 : 1);
    const text = JSON.stringify([Array.isArray(value), entries.map(([name, child]) => [name, this.#id(this.#token(child))])]);
    if (!this.#written.has(text)) this.#written.set(text, value);
    const token = this.#written.get(text);
    this.#tokens.set(value, token);
    return token;
  }

  /** The tokens of an enum. */
  #values(list: unknown): Set<unknown> {
    if (!this.#listed.has(list)) {
      this.#step(listOf(list).length);
      this.#listed.set(list, new Set(listOf(list).map(value => this.#token(value))));
    }
    return this.#listed.get(list);
  }

  #isRefused(shape: Shape): boolean {
    if (!this.#refused.has(shape)) this.#refused.set(shape, isRefused(shape));
    return this.#refused.get(shape);
  }

  /** The number of characters in a text, counted once. */
  #length(text: string): number {
    if (!this.#lengths.has(text)) {
      this.#stepText(text);
      this.#lengths.set(text, [...text].length);
    }
    return this.#lengths.get(text);
  }

  #key(first: Located, second: Located, { type, absent, within, also, ignoreRequired, ignoreUndeclared }: Options) {
    this.#step(within?.path.length ?? 0);
    // A malformed type or a field name can be a long text, so the key only holds its number.
    const idOf = (text?: string) => text === undefined ? undefined : this.#id(text);
    return JSON.stringify([
      this.#id(first.spec.shape(first.schema)), this.#id(second.spec.shape(second.schema)), idOf(type), idOf(absent),
      ignoreRequired, ignoreUndeclared, also && this.#id(also.spec.shape(also.schema)),
      within?.path.filter(({ exclusive }) => exclusive).map(({ arms, own }) => [this.#id(arms), own]),
    ]);
  }

  /** Whether the second schema accepts every value that the first one allows. */
  covers(first: Located, second: Located, options: Options = {}): boolean {
    this.#step();
    if (this.#depth > maxNesting) return false;
    const key = this.#key(first, second, options);
    const known = this.#covered.get(key);
    if (known !== undefined) return known;
    // A recursive schema holds when no step finds a difference.
    this.#covered.set(key, true);
    const start = this.#proven.push(key) - 1;
    this.#depth++;
    const result = this.same(first, second) || this.#isCovered(first, second, options) ||
      (options.also !== undefined && this.covers(options.also, second, { ...options, also: undefined, within: undefined }));
    this.#depth--;
    if (!result) {
      for (const dependent of this.#proven.splice(start)) this.#covered.delete(dependent);
      this.#covered.set(key, false);
    }
    return result;
  }

  /** Whether no value is allowed by both schemas. */
  disjoint(first: Located, second: Located, options: Pick<Options, 'type' | 'absent' | 'ignoreRequired'> = {}): boolean {
    this.#step();
    if (this.#depth > maxNesting) return false;
    const key = this.#key(first, second, options);
    const known = this.#apart.get(key);
    if (known !== undefined) return known;
    this.#apart.set(key, false);
    this.#depth++;
    const result = this.#isApart(first, second, options);
    this.#depth--;
    this.#apart.set(key, result);
    return result;
  }

  /** Whether an exclusive union that refuses the value of these branches already refuses this alternative. */
  alreadyRefused({ spec, path }: { spec: Specification; path: Branch[] }, other: Located, absent?: string): boolean {
    return path.some(branch => branch.exclusive && someSibling(branch, schema => this.covers(other, { spec, schema }, { absent })));
  }

  /** Whether each schema requires a field that the other does not describe. An open schema can still allow that field. */
  toldApart(first: Located, second: Located): boolean {
    const [one, two] = [first, second].map(({ spec, schema }) => spec.shape(schema));
    const names = (from: Located, other: Shape) => {
      const required = this.#required(from);
      this.#step(required.size);
      return [...required].some(name => !other.properties.has(name) && !other.required.has(name));
    };
    return names(first, two) && names(second, one);
  }

  #isHidden(spec: Specification, schema: unknown) {
    return spec.shape(schema).constraints[this.#hidden] === true;
  }

  #field(spec: Specification, shape: Shape, name?: string): unknown {
    this.#step(shape.dictionaries.length);
    return fieldOf(spec, shape, name);
  }

  /** What the alternatives of a schema say about a field together. */
  #anyField({ spec, schema }: Located, name?: string): unknown {
    const found: unknown[] = [];
    const schemas = new Set([schema]);
    // Alternatives added inside the loop are visited too.
    for (const alternative of schemas) {
      this.#step();
      const shape = spec.shape(alternative);
      const union = spec.alternatives(shape);
      if (union) {
        this.#step(union.schemas.length);
        for (const arm of union.schemas) schemas.add(arm);
      }
      else if (ownTypes(shape, 'object').length) found.push(this.#field(spec, shape, name) ?? true);
    }
    return spec.combine('anyOf', found);
  }

  /** The visible fields that a schema requires. */
  #required({ spec, schema }: Located): Set<string> {
    const shape = spec.shape(schema);
    if (!this.#needed.has(shape)) {
      this.#step(shape.required.size);
      this.#needed.set(shape, new Set([...shape.required].filter(name => !this.#isHidden(spec, this.#field(spec, shape, name) ?? true))));
    }
    return this.#needed.get(shape);
  }

  /** Whether two schemas and everything they refer to are written the same way. */
  same(first: Located, second: Located): boolean {
    const keyOf = (one: unknown, two: unknown) => `${this.#id(one)} ${this.#id(two)}`;
    if (isPrimitive(first.schema) || isPrimitive(second.schema)) return this.#isIdentical(first.schema, second.schema);
    const root = keyOf(first.schema, second.schema);
    // Each pair is settled once, together with all that it leads to. A difference then spreads to whatever contains it.
    const parents = new Map<string, string[]>();
    const different: string[] = [];
    const queue: { one: unknown; two: unknown; parent?: string }[] = [{ one: first.schema, two: second.schema }];
    for (const { one, two, parent } of queue) {
      this.#step();
      if (isPrimitive(one) || isPrimitive(two)) {
        if (!this.#isIdentical(one, two)) different.push(parent);
        continue;
      }
      const key = keyOf(one, two);
      const known = this.#equal.get(key);
      if (known === false && parent) different.push(parent);
      if (known !== undefined) continue;
      const seen = parents.get(key);
      if (seen) {
        seen.push(parent);
        continue;
      }
      parents.set(key, parent ? [parent] : []);
      const [a, b] = [one as Record<string, unknown>, two as Record<string, unknown>];
      this.#step(sizeOf(a) + sizeOf(b));
      const [names, others] = [Object.keys(a), Object.keys(b)];
      if (Array.isArray(a) !== Array.isArray(b) || names.length !== others.length || !names.every(name => Object.hasOwn(b, name))) {
        different.push(key);
        continue;
      }
      for (const name of names) {
        const isReference = name === '$ref' && typeof a.$ref === 'string' && typeof b.$ref === 'string';
        // The same reference can lead to a schema that changed.
        queue.push(isReference ? { one: first.spec.target(a.$ref as string), two: second.spec.target(b.$ref as string), parent: key }
          : { one: a[name], two: b[name], parent: key });
      }
    }
    const changed = new Set(different);
    for (const key of changed) for (const parent of parents.get(key) ?? []) changed.add(parent);
    for (const key of parents.keys()) this.#equal.set(key, !changed.has(key));
    return this.#equal.get(root);
  }

  /** Whether a schema accepts this value. Undefined when that is not certain. */
  #accepts({ spec, schema }: Located, value: unknown): boolean | undefined {
    this.#step();
    if (this.#depth > maxNesting) return undefined;
    const shape = spec.shape(schema);
    const { constraints } = shape;
    if (value === null && isNullable(shape)) return true;
    if (this.#isRefused(shape)) return false;
    const union = spec.alternatives(shape);
    if (union) {
      this.#depth++;
      const answers = union.schemas.map(arm => this.#accepts({ spec, schema: arm }, value));
      this.#depth--;
      const matches = answers.filter(answer => answer === true).length;
      if (union.keyword === 'anyOf' && matches) return true;
      if (matches > 1) return false;
      return answers.includes(undefined) ? undefined : matches === 1;
    }
    if (typeof value === 'string') this.#step(value.length / comparedPerItem);
    if (constraints.enum && !this.#values(constraints.enum).has(this.#token(value))) return false;
    const type = jsonType(value);
    const types = typesOf(shape);
    if (types.length && !allowsType(types, type)) return false;
    if (isNumber(value)) {
      const { low, high } = bounds(constraints);
      if (value < low.at || value > high.at || (low.open && value === low.at) || (high.open && value === high.at)) return false;
    }
    if (typeof value === 'string' && (constraints.minLength !== undefined || constraints.maxLength !== undefined)) {
      const length = this.#length(value);
      if (length < numberOr(constraints.minLength, 0) || length > numberOr(constraints.maxLength, Infinity)) return false;
    }
    const decided = type === 'string' ? keywords.string : ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'];
    const isOpen = this.#effective(shape, baseType(type)).every(key => decided.includes(key));
    return isOpen && !(type === 'object' && (shape.properties.size || shape.required.size)) ? true : undefined;
  }

  /** The keywords that can limit values of a type. */
  #effective({ constraints }: Shape, type: string): string[] {
    this.#step(sizeOf(constraints));
    return Object.keys(constraints).filter(key => !general.has(key) && !isAnnotation(key) &&
      Object.entries(keywords).every(([owner, keys]) => owner === type || !keys.includes(key)));
  }

  #isCovered(first: Located, second: Located, options: Options): boolean {
    const { type: only, absent, within } = options;
    const shape = first.spec.shape(first.schema);
    const other = second.spec.shape(second.schema);
    if (this.#isRefused(shape)) return true;
    const at = ({ spec }: Located, schema: unknown): Located => ({ spec, schema });

    const union = first.spec.alternatives(shape);
    if (union) {
      if (isNullable(shape) && (!only || only === 'null') && this.#accepts(second, null) !== true) return false;
      const exclusive = union.keyword === 'oneOf';
      return union.schemas.every((arm, own) => this.covers(at(first, arm), second, {
        ...options, within: { spec: first.spec, path: [...within?.path ?? [], { arms: union.schemas, own, exclusive }] },
      }));
    }

    const isAccepted = (value: unknown) => this.#accepts(second, value) === true || this.#accepts(first, value) === false;
    if (shape.constraints.enum) {
      const values = listOf(shape.constraints.enum);
      this.#step(values.length);
      return values.every(value => (only && !allowsType([only], jsonType(value))) || isAccepted(value));
    }

    const types = ownTypes(shape, only);
    if (!types.length) return true;
    if (types.length > 1) return types.every(type => this.covers(first, second, { ...options, type }));
    const [type] = types;
    if (type === 'null') return isAccepted(null);
    if (type === 'boolean') return [true, false].every(isAccepted);

    const choices = second.spec.alternatives(other);
    if (choices) {
      const typed = { ...options, type };
      return choices.schemas.some((arm, own) => this.covers(first, at(second, arm), typed) && (choices.keyword === 'anyOf' ||
        everySibling({ arms: choices.schemas, own, exclusive: true }, rival => this.disjoint(first, at(second, rival), { type, absent }) ||
          (within !== undefined && this.alreadyRefused(within, at(second, rival), absent)))));
    }

    if (this.#isRefused(other) || other.constraints.enum || !allowsType(ownTypes(other), type)) return false;
    const base = baseType(type);
    const known = keywords[base];
    // Nothing here interprets other keywords, so only the same ones are certain.
    const isKept = (key: string) => key !== 'conflict' && !isNode(other.constraints[key]) &&
      this.#isIdentical(this.#token(shape.constraints[key]), this.#token(other.constraints[key]));
    const isMerged = (key: string) => key === 'conflict' && other.constraints[key] === 'dictionaries';
    if (!this.#effective(other, base).every(key => known.includes(key) || isMerged(key) || isKept(key))) return false;
    switch (base) {
      case 'number': return this.#coversNumbers(shape, other, type);
      case 'string': return numberOr(shape.constraints.minLength, 0) >= numberOr(other.constraints.minLength, 0) &&
        numberOr(shape.constraints.maxLength, Infinity) <= numberOr(other.constraints.maxLength, Infinity);
      case 'array': return this.#coversArrays(first, second);
      default: return this.#coversObjects(first, second, options);
    }
  }

  #coversNumbers({ constraints }: Shape, other: Shape, type: string) {
    const [own, limits] = [bounds(constraints), bounds(other.constraints)];
    const step = other.constraints.multipleOf;
    return (own.low.at > limits.low.at || (own.low.at === limits.low.at && (own.low.open || !limits.low.open))) &&
      (own.high.at < limits.high.at || (own.high.at === limits.high.at && (own.high.open || !limits.high.open))) &&
      (step === undefined || (isNumber(step) && Number.isInteger(numberOr(constraints.multipleOf, type === 'integer' ? 1 : NaN) / step)));
  }

  #coversArrays(first: Located, second: Located) {
    const [own, other] = [first, second].map(({ spec, schema }) => spec.shape(schema).constraints);
    return numberOr(own.minItems, 0) >= numberOr(other.minItems, 0) &&
      numberOr(own.maxItems, Infinity) <= numberOr(other.maxItems, Infinity) &&
      (other.uniqueItems !== true || own.uniqueItems === true) &&
      // Leading items have schemas of their own.
      this.covers({ spec: first.spec, schema: own.prefixItems === undefined ? own.items ?? true : true }, { spec: second.spec, schema: other.items ?? true });
  }

  #coversObjects(first: Located, second: Located, { absent, also, ignoreRequired, ignoreUndeclared }: Options) {
    const own = first.spec.shape(first.schema);
    const other = second.spec.shape(second.schema);
    if (absent !== undefined && own.required.has(absent)) return true;
    if (absent !== undefined && other.required.has(absent)) return false;
    const required = this.#required(first);
    this.#step(this.#required(second).size);
    if (!ignoreRequired && !this.#required(second).isSubsetOf(required)) return false;
    this.#step(own.properties.size + own.required.size + other.properties.size + other.required.size);
    // Undefined stands for every other field.
    const names = new Set([...own.properties.keys(), ...own.required, ...other.properties.keys(), ...other.required, undefined]);
    if (absent !== undefined) names.delete(absent);
    return [...names].every(name => {
      const field = this.#field(first.spec, own, name);
      if (field === false || (field === undefined && ignoreUndeclared)) return true;
      if (this.#isHidden(first.spec, field ?? true)) return true;
      return this.covers(
        { spec: first.spec, schema: field ?? true }, { spec: second.spec, schema: this.#field(second.spec, other, name) ?? true },
        { also: also && { spec: also.spec, schema: this.#anyField(also, name) } },
      );
    });
  }

  #isApart(first: Located, second: Located, options: Pick<Options, 'type' | 'absent' | 'ignoreRequired'>): boolean {
    const shapes = [first, second].map(({ spec, schema }) => spec.shape(schema));
    if (shapes.some(shape => this.#isRefused(shape))) return true;
    const pairs: [Located, Located][] = [[first, second], [second, first]];
    for (const [index, [from, to]] of pairs.entries()) {
      const union = from.spec.alternatives(shapes[index]);
      if (!union) continue;
      return (!isNullable(shapes[index]) || (options.type && options.type !== 'null') || this.#accepts(to, null) === false) &&
        union.schemas.every(schema => this.disjoint({ spec: from.spec, schema }, to, options));
    }
    for (const [index, [, to]] of pairs.entries()) {
      const values = shapes[index].constraints.enum && listOf(shapes[index].constraints.enum);
      this.#step(values?.length ?? 0);
      if (values?.every(value =>
        (options.type && !allowsType([options.type], jsonType(value))) || this.#accepts(to, value) === false)) return true;
    }
    const [own, other] = shapes.map(shape => ownTypes(shape, options.type));
    return commonTypes(own, other).every(type => this.#areApart(pairs, baseType(type), options));
  }

  /** Whether two schemas without unions share no value of this type. */
  #areApart(pairs: [Located, Located][], type: string, { absent, ignoreRequired }: Options): boolean {
    const [[first, second]] = pairs;
    const [one, two] = [first, second].map(({ spec, schema }) => spec.shape(schema));
    const isLonger = (least: string, most: string) =>
      [[one, two], [two, one]].some(([a, b]) => numberOr(a.constraints[least], 0) > numberOr(b.constraints[most], Infinity));
    switch (type) {
      case 'number': {
        const [a, b] = [bounds(one.constraints), bounds(two.constraints)];
        return [[a.low, b.high], [b.low, a.high]].some(([low, high]) => low.at > high.at || (low.at === high.at && (low.open || high.open)));
      }
      case 'string': {
        const formatOf = ({ spec }: Located, { constraints }: Shape) => spec.label(constraints.format);
        const [a, b] = [formatOf(first, one), formatOf(second, two)];
        return isLonger('minLength', 'maxLength') || ([a, b].every(format => distinctFormats.includes(format)) && a !== b);
      }
      case 'array': {
        const [a, b] = [one, two].map(({ constraints }) => constraints);
        return isLonger('minItems', 'maxItems') || ([a, b].some(({ minItems }) => numberOr(minItems, 0) > 0) &&
          [a, b].every(({ prefixItems }) => prefixItems === undefined) &&
          this.disjoint({ spec: first.spec, schema: a.items ?? true }, { spec: second.spec, schema: b.items ?? true }));
      }
      case 'object': {
        if (absent !== undefined && (one.required.has(absent) || two.required.has(absent))) return true;
        const names = ignoreRequired ? this.#required(first) : this.#required(first).union(this.#required(second));
        this.#step(names.size);
        return [...names].some(name => {
          const [a, b] = [this.#field(first.spec, one, name), this.#field(second.spec, two, name)].map(schema => schema ?? true);
          return !this.#isHidden(first.spec, a) && !this.#isHidden(second.spec, b) &&
            this.disjoint({ spec: first.spec, schema: a }, { spec: second.spec, schema: b });
        });
      }
      default: return false;
    }
  }
}

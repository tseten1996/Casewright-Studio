import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { scrubHar, type ScrubOptions } from './scrubber.js';
import { configuredSecrets, sensitiveSegment } from './sensitive.js';

const call = { kind: z.enum(['llm', 'tool']), name: z.string().min(1), request: z.json() };
const cassetteSchema = z.strictObject({
  format: z.literal('casewright-cassette/v1'),
  entries: z.array(z.union([
    z.strictObject({ ...call, response: z.json() }),
    z.strictObject({ ...call, error: z.string() }),
  ])),
});
export type Cassette = z.infer<typeof cassetteSchema>;
export type CassetteEntry = Cassette['entries'][number];

// Recording and replay share this middleware, so callers wrap each LLM turn or tool call once.
export interface CassetteSession {
  replaying: boolean;
  call<T>(kind: CassetteEntry['kind'], name: string, request: unknown, live: () => Promise<T>): Promise<T>;
}

const marker = '[REDACTED]';
// The artifact scrubber handles credentials. Cassettes also remove emails, US social security
// numbers and payment cards found anywhere in the text. Bounded repeats keep long input linear.
const personalData = new RegExp([
  String.raw`[\p{L}\p{N}.!#$%&'*+/=?^_{|}~-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,63}`,
  String.raw`\b\d{3}-\d{2}-\d{4}\b`,
  String.raw`\b[2-6]\d{3}([ -]?)\d{4}\1\d{4}\1\d{4}\b`,
  String.raw`\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b`,
].join('|'), 'gu');

function redactPersonal(value: unknown, hidden = false): unknown {
  if (typeof value === 'string') return hidden ? marker : value.replace(personalData, marker);
  if (typeof value === 'number') return hidden ? marker : value;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactPersonal(item, hidden));
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    // Model usage such as totalTokens is a count, not a credential.
    const count = typeof child === 'number' && /tokens$/i.test(key);
    return [key.replace(personalData, marker), redactPersonal(child, hidden || (!count && sensitiveSegment(key)))];
  }));
}

function scrub<T>(input: T, { secrets = [] }: ScrubOptions) {
  const text = JSON.stringify(input);
  if (text === undefined) throw new Error('Cassette values must be JSON.');
  const options = { secrets: [...configuredSecrets(), ...secrets] };
  let value: unknown = JSON.parse(text);
  let reviewRequired = false;
  // One redaction can expose another, so repeat until nothing changes. Replay relies on this:
  // scrubbing a recorded value again must leave it as it is.
  for (let previous: unknown; !isDeepStrictEqual(value, previous);) {
    previous = value;
    const { har, report } = scrubHar({ body: value }, options);
    reviewRequired ||= report.reviewRequired;
    value = redactPersonal((har as { body: unknown }).body);
  }
  return { value: value as T, reviewRequired };
}

// Cassette files are untrusted. Refuse one that was edited by hand to hold private data.
export function validateCassette(input: unknown, options: ScrubOptions = {}): Cassette {
  let cassette: Cassette;
  try {
    cassette = cassetteSchema.parse(JSON.parse(JSON.stringify(input)));
  } catch {
    throw new Error('Invalid cassette.');
  }
  for (const { kind, ...fields } of cassette.entries) {
    if (Object.values(fields).some(value => !isDeepStrictEqual(scrub(value, options).value, value)))
      throw new Error('Cassette contains unscrubbed data. Record it again.');
  }
  return cassette;
}

export function recordCassette(options: ScrubOptions = {}): CassetteSession & { cassette(): Cassette; reviewRequired(): boolean } {
  const entries: Array<Partial<CassetteEntry>> = [];
  let reviewRequired = false;
  function clean<T>(input: T): T {
    const result = scrub(input, options);
    reviewRequired ||= result.reviewRequired;
    return result.value;
  }
  return {
    replaying: false,
    async call(kind, name, request, live) {
      // Reserve the slot before awaiting so concurrent calls keep the order they started in.
      const entry: Record<string, unknown> = { kind, name: clean(name), request: clean(request) };
      entries.push(entry);
      let response: Awaited<ReturnType<typeof live>>;
      try {
        response = await live();
      } catch (error) {
        entry.error = clean(error instanceof Error ? error.message : String(error));
        throw error;
      }
      entry.response = clean(response);
      return response;
    },
    // Images and video cannot be scrubbed, so a person must check them before sharing the file.
    reviewRequired: () => reviewRequired,
    cassette(): Cassette {
      if (entries.some(entry => !('response' in entry || 'error' in entry)))
        throw new Error('Cassette has an unfinished call.');
      return { format: 'casewright-cassette/v1', entries: structuredClone(entries) as CassetteEntry[] };
    },
  };
}

export function replayCassette(input: unknown, options: ScrubOptions = {}): CassetteSession & { finish(): void } {
  const { entries } = validateCassette(input, options);
  let played = 0;
  let mismatch: Error | undefined;
  return {
    replaying: true,
    async call<T>(kind, name, request) {
      if (mismatch) throw mismatch;
      const entry = entries[played];
      const actual = { kind, name: scrub(name, options).value, request: scrub(request, options).value };
      if (!entry || !isDeepStrictEqual({ kind: entry.kind, name: entry.name, request: entry.request }, actual)) {
        const expected = entry ? entry.kind + ' ' + entry.name : 'no further calls';
        mismatch = new Error(`Cassette mismatch at call ${played + 1}: expected ${expected}, received ${kind} ${actual.name}` +
          (entry?.kind === kind && entry.name === actual.name ? ' with different arguments.' : '.'));
        throw mismatch;
      }
      played++;
      if ('error' in entry) throw new Error(entry.error);
      return entry.response as T;
    },
    finish() {
      if (mismatch) throw mismatch;
      const left = entries.length - played;
      if (left) throw new Error(`Cassette has ${left} unplayed call${left === 1 ? '' : 's'}.`);
    },
  };
}

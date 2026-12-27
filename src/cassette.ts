import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { emptyReport, scrubHar, scrubText, type ScrubOptions, type ScrubReport } from './scrubber.js';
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

// Different private arguments all redact to the same marker, so strict replay refuses to compare
// them. Set allowRedacted to accept that a changed private argument goes unnoticed.
export type ReplayOptions = ScrubOptions & { allowRedacted?: boolean };

const marker = '[REDACTED]';
// The artifact scrubber handles credentials. Cassettes also remove emails, US social security
// numbers and payment cards found anywhere in the text. Bounded repeats keep long input linear.
const personalData = new RegExp([
  String.raw`[\p{L}\p{N}.!#$%&'*+/=?^_{|}~-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,63}`,
  String.raw`\b\d{3}-\d{2}-\d{4}\b`,
  String.raw`\b[2-6]\d{3}([ -]?)\d{4}\1\d{4}\1\d{4}\b`,
  String.raw`\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b`,
].join('|'), 'gu');

// A bearer value of any length, including after the word "token".
const bearer = /\bBearer\s+(?:token\s*[:=]?\s+)?[\w.+/~=-]+/gi;
// A name, then a quoted, escaped or bare value. JSON null, booleans and containers do not match.
const assignment = /(?<![\w.-])([\w.-]+)(\\*["'])?(\s*[:=]\s*)(?!(?:null|true|false)\b|[[{])("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\\+["'][^"'\\]*(?:\\+["'])?|[^\s"',;&<>}]+)/g;
const credentialName = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|private|secret|access)[-_]?key)$/i;

function privateField(name: string, numeric: boolean) {
  // Model usage such as totalTokens is a count, not a credential.
  return sensitiveSegment(name) && !(numeric && /tokens$/i.test(name));
}

function redactFragments(text: string, options: ScrubOptions, report: ScrubReport) {
  return scrubText(text, report, options)
    .replace(bearer, marker)
    .replace(assignment, (match, name, quote = '', separator, value) => {
      // Prose uses words such as "email:" as labels, so bare names need to be credentials.
      const hidden = quote ? privateField(name, /^\d+$/.test(value)) : credentialName.test(name);
      const wrapper = value.match(/^\\*["']/)?.[0] ?? '';
      return hidden ? name + quote + separator + wrapper + marker + wrapper : match;
    })
    .replace(personalData, marker);
}

function redactText(text: string, options: ScrubOptions, report: ScrubReport): string {
  let lossy = false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_, value) => {
      lossy ||= Number.isInteger(value) && !Number.isSafeInteger(value);
      return value;
    });
  } catch { /* Not JSON. */ }
  if (parsed && typeof parsed === 'object') {
    const cleaned = scrubJson(parsed, options, report);
    if (!isDeepStrictEqual(cleaned, parsed)) {
      if (lossy) throw new Error('Cassette cannot scrub JSON text that holds very large numbers.');
      return JSON.stringify(cleaned);
    }
  }
  // Parsing hides a repeated key, so check the text of clean JSON as well.
  return redactFragments(text, options, report);
}

function redactValue(value: unknown, options: ScrubOptions, report: ScrubReport, hidden = false): unknown {
  if (hidden && (typeof value === 'string' || typeof value === 'number')) return marker;
  if (typeof value === 'string') return redactText(value, options, report);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, options, report, hidden));
  const names = new Set<string>();
  let copies = 1;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const base = redactFragments(key, options, report);
    let name = base;
    // Two private keys can redact to the same name. Number them so no entry is lost.
    while (names.has(name)) name = base + ' ' + ++copies;
    names.add(name);
    return [name, redactValue(child, options, report, hidden || privateField(name, typeof child === 'number'))];
  }));
}

// One redaction can expose another, so repeat until nothing changes. Replay relies on this:
// scrubbing a recorded value again must leave it as it is.
function scrubJson(value: unknown, options: ScrubOptions, report: ScrubReport): unknown {
  for (let previous: unknown; !isDeepStrictEqual(value, previous);) {
    previous = value;
    const result = scrubHar({ body: redactValue(value, options, report) }, options);
    report.reviewRequired ||= result.report.reviewRequired;
    value = (result.har as { body: unknown }).body;
  }
  return value;
}

function toJson(input: unknown): unknown {
  const text = JSON.stringify(input);
  if (text === undefined) throw new Error('Cassette values must be JSON.');
  return JSON.parse(text, (key, value) => {
    // Schema parsing drops this key, so refuse it instead of changing the value.
    if (key === '__proto__') throw new Error('Cassette values cannot use the key __proto__.');
    return value;
  });
}

function scrub<T>(input: T, { secrets = [] }: ScrubOptions) {
  const report = emptyReport();
  const value = scrubJson(toJson(input), { secrets: [...configuredSecrets(), ...secrets] }, report);
  return { value: value as T, reviewRequired: report.reviewRequired };
}

// Cassette files are untrusted. Refuse one that was edited by hand to hold private data.
export function validateCassette(input: unknown, options: ScrubOptions = {}): Cassette {
  let cassette: Cassette;
  try {
    cassette = cassetteSchema.parse(toJson(input));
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

export function replayCassette(input: unknown, options: ReplayOptions = {}): CassetteSession & { finish(): void } {
  const { entries } = validateCassette(input, options);
  let played = 0;
  let mismatch: Error | undefined;
  return {
    replaying: true,
    async call<T>(kind, name, request) {
      if (mismatch) throw mismatch;
      const entry = entries[played];
      const actual = { kind, name: scrub(name, options).value, request: scrub(request, options).value };
      let problem: string | undefined;
      if (!entry || !isDeepStrictEqual({ kind: entry.kind, name: entry.name, request: entry.request }, actual)) {
        const expected = entry ? entry.kind + ' ' + entry.name : 'no further calls';
        problem = `expected ${expected}, received ${kind} ${actual.name}` +
          (entry?.kind === kind && entry.name === actual.name ? ' with different arguments.' : '.');
      } else if (!options.allowRedacted && JSON.stringify(actual).includes(marker)) {
        problem = 'redacted arguments cannot be compared.';
      }
      if (problem) {
        mismatch = new Error(`Cassette mismatch at call ${played + 1}: ${problem}`);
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

import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { emptyReport, scrubHar, scrubText, type ScrubOptions, type ScrubReport } from './scrubber.js';
import { configuredSecrets, credentialValue, sensitiveSegment } from './sensitive.js';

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

// A bearer value of any length, including after the words "token" or "token:".
const bearer = /\bBearer(?:\s*[:=]\s*|\s+)(?:token(?:\s*[:=]\s*|\s+))?\\*["']?[\w.+/~=-]+/gi;
// Private keys, authorization headers and well-known token formats, matched whole like the shared scrubber does.
const token = /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)|(?<=\bauthorization:[ \t]{0,64})Basic[ \t]+[\w.+/~=-]+|\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]*|sk-[\w-]{12,}|gh[pousr]_[\w-]+|github_pat_[\w-]+)/gi;
const basic = /\bBasic[ \t]+[\w.+/~=-]+/gi;
// A query parameter in a URL, which may be HTML-escaped, JSON-escaped or percent-encoded inside another URL.
const query = /(?:[?&](?:amp;)?|\\u0026|%(?:25)*(?:3F|26))([^\s?&#=%"<>]+)(?:=|%(?:25)*3D)/gi;
const queryValue = /[^\s&#"<>]+/y;
// A name with an optional closing quote, then a separator that may be percent-encoded.
const label = /(?<![\w.-])([\w.-]+)(\\*["'])?(?:\s*[:=]\s*|%3[AD])/gi;
// A quoted, escaped or bare value. JSON null, booleans, containers and a whole marker do not match.
const labelValue = /(?!(?:null|true|false|\[REDACTED\])(?:[\s"',;&<>}\]]|$)|[[{](?:[\s"'\\[{\]}]|$))(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\\+["'][^"'\\]*(?:\\+["'])?|[^\s"',;&<>}]+)/y;
const credentialName = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|private|secret|access)[-_ ]?key)$/i;

function privateField(name: string, numeric: boolean) {
  // Model usage such as totalTokens is a count, not a credential.
  return sensitiveSegment(name) && !(numeric && /tokens$/i.test(name));
}

type Span = [start: number, end: number];

function matches(text: string, pattern: RegExp): Span[] {
  return Array.from(text.matchAll(pattern), match => [match.index, match.index + match[0].length]);
}

// The shared scrubber skips secrets shorter than eight characters, so cassettes find them all here.
function secretSpans(text: string, secrets: string[]) {
  const spans: Span[] = [];
  for (const secret of secrets)
    for (let at = -1; (at = text.indexOf(secret, at + 1)) >= 0; ) spans.push([at, at + secret.length]);
  return spans;
}

function labeledSpans(text: string) {
  const spans: Span[] = [];
  label.lastIndex = 0;
  for (let match; (match = label.exec(text)); ) {
    const [, name, quote] = match;
    // Prose uses words such as "email:" as labels, so bare names need to be credentials.
    // Look back a little for names with a space, such as "api key".
    const credential = credentialName.test(text.slice(Math.max(0, match.index - 8), match.index + name.length));
    // Continue right after an ordinary label, because its value can hold another one.
    if (!sensitiveSegment(name) && (quote || !credential)) continue;
    const valueStart = labelValue.lastIndex = label.lastIndex;
    const value = labelValue.exec(text)?.[0];
    if (!value) continue;
    // Keep the quotes around the value. A value cut short has no closing quote.
    const open = value.match(/^\\*["']/)?.[0].length ?? 0;
    const close = open && value.length >= 2 * open && value.endsWith(value.slice(0, open)) ? open : 0;
    const content = value.slice(open, value.length - close);
    if (quote ? !privateField(name, /^\d+$/.test(value)) : !credential && !credentialValue(content)) continue;
    label.lastIndex = valueStart + value.length;
    spans.push([valueStart + open, label.lastIndex - close]);
  }
  return spans;
}

function querySpans(text: string) {
  const spans: Span[] = [];
  query.lastIndex = 0;
  for (let match; (match = query.exec(text)); ) {
    // Continue right after an ordinary parameter, because its value can hold another URL.
    if (!sensitiveSegment(match[1])) continue;
    const start = queryValue.lastIndex = query.lastIndex;
    if (!queryValue.test(text)) continue;
    query.lastIndex = queryValue.lastIndex;
    spans.push([start, query.lastIndex]);
  }
  return spans;
}

// Find everything in the original text before replacing any of it. Replacing one match first could
// rename a label or split a credential or secret, and leave the rest of it behind.
function redactFragments(text: string, options: ScrubOptions, report: ScrubReport) {
  const spans = [
    ...secretSpans(text, options.secrets), ...labeledSpans(text), ...querySpans(text),
    ...matches(text, bearer), ...matches(text, token), ...matches(text, personalData),
    // "Basic" is also an ordinary word, so let the shared scrubber decide.
    ...matches(text, basic).filter(([start, end]) => scrubText(text.slice(start, end), emptyReport()).startsWith(marker)),
    // Existing markers take part, so a secret such as "RED" cannot split them.
    ...matches(text, /\[REDACTED\]/g),
  ].sort((a, b) => a[0] - b[0]);
  let output = '', end = 0;
  for (const [start, stop] of spans) {
    if (!end || start >= end) output += text.slice(end, start) + marker;
    end = Math.max(end, stop);
  }
  return scrubText(output + text.slice(end), report, options);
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
  const fragments = redactFragments(text, options, report);
  if (!parsed || typeof parsed !== 'object') return fragments;
  const cleaned = scrubJson(parsed, options, report);
  // Parsing hides a repeated key, so the text must be clean as well. Write the parsed value
  // rather than the edited text, which may no longer be valid JSON.
  if (fragments === text && isDeepStrictEqual(cleaned, parsed)) return text;
  if (lossy) throw new Error('Cassette cannot scrub JSON text that holds very large numbers.');
  return JSON.stringify(cleaned);
}

// The shared scrubber hides whole fields by their context, such as { name: 'apiKey', value }. It reads
// the original names here, because redacting a configured secret can change them.
function redactValue(value: unknown, shared: unknown, options: ScrubOptions, report: ScrubReport, hidden = false): unknown {
  if (shared === marker || (hidden && (typeof value === 'string' || typeof value === 'number'))) return marker;
  if (typeof value === 'string') return redactText(value, options, report);
  if (typeof value === 'number' && secretSpans(String(value), options.secrets).length) return marker;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item, i) => redactValue(item, shared?.[i], options, report, hidden));
  const names = new Set<string>();
  let copies = 1;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const base = redactFragments(key, options, report);
    let name = base;
    // Two private keys can redact to the same name. Number them so no entry is lost.
    while (names.has(name)) name = base + ' ' + ++copies;
    names.add(name);
    // Judge the name before configured secrets are cut from it. An imported key may already be cut,
    // such as "[REDACTED]Key", so judge what is left. An email used as a key is not a label.
    const original = redactFragments(key, { secrets: [] }, report).replaceAll(marker, '');
    const isPrivate = privateField(original, typeof child === 'number');
    return [name, redactValue(child, shared?.[scrubText(key, emptyReport())], options, report, hidden || isPrivate)];
  }));
}

// One redaction can expose another, so repeat until nothing changes. Replay relies on this:
// scrubbing a recorded value again must leave it as it is.
function scrubJson(value: unknown, options: ScrubOptions, report: ScrubReport): unknown {
  function scrubShared(body: unknown, sharedOptions?: ScrubOptions) {
    const result = scrubHar({ body }, sharedOptions);
    report.reviewRequired ||= result.report.reviewRequired;
    return (result.har as { body: unknown }).body;
  }
  for (let previous: unknown; !isDeepStrictEqual(value, previous);) {
    previous = value;
    value = scrubShared(redactValue(value, scrubShared(value), options, report), options);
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

// Longest first, so a secret that contains another is removed whole.
function withSecrets({ secrets = [] }: ScrubOptions): ScrubOptions {
  if (secrets.some(secret => typeof secret !== 'string' || !secret.trim()))
    throw new Error('Cassette secrets must be non-blank text.');
  return { secrets: [...configuredSecrets(), ...secrets].sort((a, b) => b.length - a.length) };
}

function scrub<T>(input: T, options: ScrubOptions) {
  const report = emptyReport();
  const value = scrubJson(toJson(input), options, report);
  return { value: value as T, reviewRequired: report.reviewRequired };
}

// Cassette files are untrusted. Refuse one that was edited by hand to hold private data.
export function validateCassette(input: unknown, options: ScrubOptions = {}): Cassette {
  const scrubOptions = withSecrets(options);
  let cassette: Cassette;
  try {
    cassette = cassetteSchema.parse(toJson(input));
  } catch {
    throw new Error('Invalid cassette.');
  }
  for (const { kind, ...fields } of cassette.entries) {
    if (Object.values(fields).some(value => !isDeepStrictEqual(scrub(value, scrubOptions).value, value)))
      throw new Error('Cassette contains unscrubbed data. Record it again.');
  }
  return cassette;
}

export function recordCassette(options: ScrubOptions = {}): CassetteSession & { cassette(): Cassette; reviewRequired(): boolean } {
  const scrubOptions = withSecrets(options);
  const entries: Array<Partial<CassetteEntry>> = [];
  let reviewRequired = false;
  function clean<T>(input: T): T {
    const result = scrub(input, scrubOptions);
    reviewRequired ||= result.reviewRequired;
    return result.value;
  }
  return {
    replaying: false,
    async call(kind, name, request, live) {
      // Reserve the slot before awaiting so concurrent calls keep the order they started in.
      const entry: Record<string, unknown> = { kind };
      entries.push(entry);
      entry.name = clean(name);
      entry.request = clean(request);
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
  const scrubOptions = withSecrets(options);
  let played = 0;
  let failure: Error | undefined;
  function nextEntry(kind: CassetteEntry['kind'], name: string, request: unknown) {
    const entry = entries[played];
    const actual = { kind, name: scrub(name, scrubOptions).value, request: scrub(request, scrubOptions).value };
    const problem = `Cassette mismatch at call ${played + 1}: `;
    if (!entry || !isDeepStrictEqual({ kind: entry.kind, name: entry.name, request: entry.request }, actual)) {
      const expected = entry ? entry.kind + ' ' + entry.name : 'no further calls';
      throw new Error(`${problem}expected ${expected}, received ${kind} ${actual.name}` +
        (entry?.kind === kind && entry.name === actual.name ? ' with different arguments.' : '.'));
    }
    if (!options.allowRedacted && JSON.stringify(actual).includes(marker))
      throw new Error(problem + 'redacted arguments cannot be compared.');
    played++;
    return entry;
  }
  return {
    replaying: true,
    async call<T>(kind, name, request) {
      if (failure) throw failure;
      let entry: CassetteEntry;
      try {
        entry = nextEntry(kind, name, request);
      } catch (error) {
        // Keep every rejection, so catching it cannot turn a failed replay into a pass.
        failure = error;
        throw error;
      }
      if ('error' in entry) throw new Error(entry.error);
      return entry.response as T;
    },
    finish() {
      if (failure) throw failure;
      const left = entries.length - played;
      if (left) throw new Error(`Cassette has ${left} unplayed call${left === 1 ? '' : 's'}.`);
    },
  };
}

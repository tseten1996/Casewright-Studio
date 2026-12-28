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
// A query parameter in a URL. Escaped separators are found once the text around them is decoded.
const query = /[?&]([^\s?&#="<>]+)=/g;
const queryValue = /[^\s&#"<>]+/y;
// A name with an optional closing quote, then a separator that may be percent-encoded.
const label = /(?<![\w.-])([\w.-]+)(\\*["'])?(?:\s*[:=]\s*|%3[AD])/gi;
// A quoted, escaped or bare value. JSON null, booleans, containers and a whole marker do not match.
const labelValue = /(?!(?:null|true|false|\[REDACTED\])(?:[\s"',;&<>}\]]|$)|[[{](?:[\s"'\\[{\]}]|$))(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\\+["'][^"'\\]*(?:\\+["'])?|[^\s"',;&<>}]+)/y;
const credentialName = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|private|secret|access)[-_ ]?key)$/i;

// Fields that name another field, such as { name: 'apiKey', value } or { key: 'apiKey', value }.
const pairName = /^(?:name|key|id|field|header)$/i;
const pairValue = /^values?$/i;

type Span = [start: number, end: number];
// Decoded text. The character at index i starts at starts[i] in the text it was decoded from.
type Decoded = { text: string; starts: Uint32Array };

const entities: Record<string, string> = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', equals: '=', quest: '?', colon: ':', comma: ',', percnt: '%', bsol: '\\',
  lowbar: '_', lcub: '{', lbrace: '{', rcub: '}', rbrace: '}', lsqb: '[', lbrack: '[', rsqb: ']', rbrack: ']',
};
const controls: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

// HTML allows any number of leading zeros and replaces numbers that are not characters.
function codePoint(code: number) {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
}

// Named references cover only ASCII, because credential names and separators use nothing else.
// Numbers and the oldest names also count without the semicolon, as they do in HTML.
const decoders: Array<[pattern: RegExp, decode: (match: RegExpMatchArray) => string]> = [
  [/\\(?:u([\da-f]{4})|x([\da-f]{2})|([^]))/gi, ([, unicode, hex, char]) =>
    char ? controls[char] ?? char : String.fromCharCode(parseInt(unicode ?? hex, 16))],
  [new RegExp(`&(?:#(\\d+);?|#x([\\da-f]+);?|(${Object.keys(entities).join('|')});|(amp|quot|lt|gt))`, 'gi'),
    ([, decimal, hex, name, legacy]) =>
      name || legacy ? entities[(name ?? legacy).toLowerCase()] : codePoint(decimal ? Number(decimal) : parseInt(hex, 16))],
  [/%([0-7][\da-f])/gi, ([, hex]) => String.fromCharCode(parseInt(hex, 16))],
];

function decodeWith([pattern, decode]: typeof decoders[number], text: string): Decoded | undefined {
  let output = '', end = 0;
  const starts = new Uint32Array(text.length + 1);
  function copy(to: number) {
    for (let i = end; i < to; i++) starts[output.length + i - end] = i;
    output += text.slice(end, to);
  }
  for (const match of text.matchAll(pattern)) {
    copy(match.index);
    const start = output.length;
    output += decode(match);
    // One character can take two places, such as an emoji.
    starts.fill(match.index, start, output.length);
    end = match.index + match[0].length;
  }
  if (!end) return;
  copy(text.length);
  starts[output.length] = text.length;
  return { text: output, starts };
}

// Undo one level of one encoding at a time, so an encoded separator inside a value ends the value
// only after the whole value has been seen.
function decodeLayers(text: string): Decoded[] {
  const layers: Decoded[] = [];
  let starts: Uint32Array | undefined;
  for (;;) {
    let next: Decoded | undefined;
    for (const decoder of decoders) if ((next = decodeWith(decoder, text))) break;
    if (!next) return layers;
    if (layers.length >= 24) throw new Error('Cassette text is encoded too many times to scrub.');
    const outer = starts;
    text = next.text;
    starts = outer ? next.starts.map(at => outer[at]) : next.starts;
    layers.push({ text, starts });
  }
}

function toOriginal(spans: Span[], { starts }: Decoded) {
  return spans.map(([start, end]): Span => [starts[start], starts[end]]);
}

function decoded(text: string) {
  return decodeLayers(text).at(-1)?.text ?? text;
}

function privateName(name: string) {
  const plain = decoded(name);
  return sensitiveSegment(plain) || /^(?:set-cookie|proxy-authorization)$/i.test(plain);
}

function privateField(name: string, numeric: boolean) {
  // Model usage such as totalTokens is a count, not a credential.
  return privateName(name) && !(numeric && /tokens$/i.test(name));
}

// An imported name may already have a configured secret cut from it, so judge what is left.
function namesPrivateValue(fields: Array<[string, unknown]>) {
  return fields.some(([key, value]) => pairName.test(key) && typeof value === 'string' &&
    privateName(value.replaceAll(marker, '')));
}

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
    // The last name counts when an encoded address is part of the match, such as "next%3D/a%3Fkey".
    if (!privateName(decoded(match[1]).split(/[?&=]/).at(-1))) continue;
    const start = queryValue.lastIndex = query.lastIndex;
    if (!queryValue.test(text)) continue;
    query.lastIndex = queryValue.lastIndex;
    spans.push([start, query.lastIndex]);
  }
  return spans;
}

// A list, object or value found in text that need not be valid JSON. Reading continues at next.
type Loose = { start: number; end: number; next: number; closed: boolean; value?: unknown; fields?: Array<[name: string, child: Loose, key?: Loose]> };

const looseString = /"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\[^][^'\\]*)*(?:'|\\?$)/y;
const looseName = /(?:\[REDACTED\]|[^\s"'{}[\],;:=])(?:\[REDACTED\]|[^\s"{}[\],;:=])*/y;
const looseValue = /(?:\[REDACTED\]|[^\s"'{}[\],])(?:\[REDACTED\]|[^"{}[\],\n])*/y;
const looseSeparator = /\s*(?:=>|[:=])\s*/y;

function matchAt(pattern: RegExp, text: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

function readLoose(text: string, start: number, bare: RegExp, depth: number): Loose | undefined {
  if ((text[start] === '{' || text[start] === '[') && !text.startsWith(marker, start)) return readContainer(text, start, depth);
  const quoted = matchAt(looseString, text, start);
  if (quoted) {
    const ended = quoted.length > 1 && quoted.endsWith(quoted[0]);
    const next = start + quoted.length;
    // Text right after the closing quote means that the quote belonged to something inside the string.
    const closed = ended && /^[\s,;:=}\]]?$/.test(text.charAt(next));
    return { start: start + 1, end: ended ? next - 1 : next, next, closed, value: quoted.slice(1, ended ? -1 : undefined) };
  }
  const raw = matchAt(bare, text, start)?.trimEnd();
  if (!raw) return;
  const value = /^(?:null|true|false)$/.test(raw) ? null : Number.isFinite(Number(raw)) ? Number(raw) : raw;
  return { start, end: start + raw.length, next: start + raw.length, closed: true, value };
}

function readContainer(text: string, start: number, depth = 1): Loose {
  // The shared scrubber has the same limit.
  if (depth > 63) throw new Error('Artifact too deep.');
  const fields: Loose['fields'] = [];
  let at = start + 1, closed = true;
  while (at < text.length) {
    if (text[at] === '}' || text[at] === ']') return { start, end: at + 1, next: at + 1, closed, fields };
    const item = /[\s,;]/.test(text[at]) ? undefined : readLoose(text, at, looseName, depth + 1);
    at = item?.next ?? at + 1;
    if (!item) continue;
    closed &&= item.closed;
    const separator = item.fields ? undefined : matchAt(looseSeparator, text, at);
    if (!separator) {
      fields.push([String(fields.length), item]);
      continue;
    }
    at += separator.length;
    const child = readLoose(text, at, looseValue, depth + 1);
    if (!child) continue;
    closed &&= child.closed;
    fields.push([decoded(String(item.value)), child, item]);
    at = child.next;
  }
  return { start, end: at, next: at, closed: false, fields };
}

function toValue({ value, fields }: Loose): unknown {
  if (!fields) return typeof value === 'string' ? decoded(value) : value;
  // A list has only the numbered names given to it above.
  if (fields.every(([name], i) => name === String(i))) return fields.map(([, child]) => toValue(child));
  return Object.fromEntries(fields.map(([name, child]) => [name, toValue(child)]));
}

// Apply the rules for whole fields to JSON inside other text, such as Result: {"name":"apiKey","value":"..."}.
function embeddedSpans(text: string): Span[] {
  const spans: Span[] = [];
  const scanned = new Set<number>();
  // A string can hold JSON of its own, with or without escapes. Its text is always shorter than the
  // text around it, and is read once however often that text is, so this ends quickly.
  function scanString({ start, value }: Loose) {
    if (typeof value !== 'string' || scanned.has(start)) return;
    scanned.add(start);
    const inner = decodeWith(decoders[0], value);
    const found = inner ? toOriginal(embeddedSpans(inner.text), inner) : embeddedSpans(value);
    for (const [from, to] of found) spans.push([start + from, start + to]);
  }
  function visit(node: Loose, shared: unknown, hidden: boolean) {
    const { start, end, value, fields } = node;
    if (shared === marker || (hidden && (typeof value === 'string' || typeof value === 'number'))) {
      spans.push([start, end]);
      return;
    }
    if (!fields) {
      scanString(node);
      return;
    }
    const pair = namesPrivateValue(fields.map(([name, child]) => [name, child.value]));
    for (const [name, child, key] of fields) {
      if (key) scanString(key);
      visit(child, shared?.[scrubText(name, emptyReport())],
        hidden || privateField(name, typeof child.value === 'number') || (pair && pairValue.test(name)));
    }
  }
  // An unclosed bracket or misplaced quote can swallow later JSON, so look again right after it.
  // The limit keeps text with many of them fast.
  let retries = 64;
  const open = /\{|\[(?!REDACTED\])/g;
  for (let match; (match = open.exec(text)); ) {
    const root = readContainer(text, match.index);
    visit(root, scrubShared(toValue(root), emptyReport()), false);
    if (root.closed || !retries--) open.lastIndex = root.next;
  }
  return spans;
}

function privateSpans(text: string, secrets: string[]): Span[] {
  return [
    ...secretSpans(text, secrets), ...labeledSpans(text), ...querySpans(text), ...embeddedSpans(text),
    ...matches(text, bearer), ...matches(text, token), ...matches(text, personalData),
    // "Basic" is also an ordinary word, so let the shared scrubber decide.
    ...matches(text, basic).filter(([start, end]) => scrubText(text.slice(start, end), emptyReport()).startsWith(marker)),
    // Existing markers take part, so a secret such as "RED" cannot split them.
    ...matches(text, /\[REDACTED\]/g),
  ];
}

// Find everything in the original text before replacing any of it. Replacing one match first could
// rename a label or split a credential or secret, and leave the rest of it behind.
function redactFragments(text: string, options: ScrubOptions, report: ScrubReport) {
  const spans = [
    ...privateSpans(text, options.secrets),
    ...decodeLayers(text).flatMap(layer => toOriginal(privateSpans(layer.text, options.secrets), layer)),
  ].sort((a, b) => a[0] - b[0]);
  let output = '', end = 0;
  for (const [start, stop] of spans) {
    if (!end || start >= end) output += text.slice(end, start) + marker;
    end = Math.max(end, stop);
  }
  return scrubText(output + text.slice(end), report, options);
}

function scrubShared(body: unknown, report: ScrubReport, options?: ScrubOptions) {
  const result = scrubHar({ body }, options);
  report.reviewRequired ||= result.report.reviewRequired;
  return (result.har as { body: unknown }).body;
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
  const pair = namesPrivateValue(Object.entries(value));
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
    const isPrivate = privateField(original, typeof child === 'number') || (pair && pairValue.test(key));
    return [name, redactValue(child, shared?.[scrubText(key, emptyReport())], options, report, hidden || isPrivate)];
  }));
}

// One redaction can expose another, so repeat until nothing changes. Replay relies on this:
// scrubbing a recorded value again must leave it as it is.
function scrubJson(value: unknown, options: ScrubOptions, report: ScrubReport): unknown {
  for (let previous: unknown; !isDeepStrictEqual(value, previous);) {
    previous = value;
    value = scrubShared(redactValue(value, scrubShared(value, report), options, report), report, options);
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

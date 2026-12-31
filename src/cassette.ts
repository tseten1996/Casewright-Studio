/*
 * Scrubbing contract
 *
 * The recorder removes the data below before it returns a cassette. validateCassette applies the same rules
 * and refuses a file that still holds any of it. Values are read as JSON, and text is also read with JSON,
 * HTML, percent and form encoding undone. For HTML, that covers decimal and hexadecimal character references
 * and the names in `entities`: those for ASCII, which include the XML names amp, lt, gt, quot and apos, those for
 * Latin-1, and a few common symbols. Any other name, such as &alpha;, stays as written, and makes a URL that
 * holds it unreadable unless it is query data.
 *
 * Guaranteed:
 * - Configured secrets: every value in `secrets` and the keys Studio reads from the environment, matched as
 *   exact text of any length.
 * - Sensitive keys: values of fields, and of name and value pairs, whose name is a password, token, secret, key,
 *   session, login or similar, as decided by privateName(). This includes well-formed JSON inside text.
 * - HTTP headers: the whole value of Authorization, Cookie, Set-Cookie, their prefixed forms such as
 *   X-Authorization, and X- headers that privateName() accepts, such as X-API-Key. One name policy covers maps,
 *   tuples and flat lists under a headers field, and header lines in text. A line that holds only null or
 *   undefined has no value to remove.
 * - URLs: the user and password before the host, also without a scheme, and query values whose name privateName()
 *   accepts. Names such as `code` and `signature` are not on that list.
 * - Tokens: Bearer and Basic credentials, JWTs, including those with whitespace around the opening brace of a
 *   header of any length, private key blocks, and sk-, gh*_ and github_pat_ tokens.
 *   Tokens of other vendors are only removed under a sensitive name or as a configured secret.
 * - Email addresses, US social security numbers, and Visa, Mastercard, American Express, Discover, JCB and
 *   Diners Club numbers of 13 to 16 digits, as text or as numbers.
 * - Failing closed: numbers that are not finite are refused. A URL whose encoding cannot be read, such as one with
 *   an invalid percent escape in its path, is removed whole, and refused on import. Text that is nested or
 *   encoded too deeply is refused.
 * - Time that grows in proportion to the length of the text, including hostile text.
 *
 * Not guaranteed, and left to human review:
 * - Free text built to mislead the scrubber, such as malformed HTML or quotes left open across lines, spaces in
 *   relative links, or numeric host forms such as 127.1. Detection there is best effort, not proof of zero leaks.
 * - Text that reads as ordinary writing: a loopback address followed by a scoped package name is not a URL
 *   password, and a list of table columns holds names, not values.
 * - Private data with no known pattern or name, and anything inside images or video.
 *
 * A cassette is a local file. A person must review it before sharing or committing it, as with every other
 * Studio artifact.
 */
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { emptyReport, scrubHar, scrubText, type ScrubOptions, type ScrubReport } from './scrubber.js';
import { configuredSecrets, credentialValue, sensitiveSegment } from './sensitive.js';

const call = { kind: z.enum(['llm', 'tool']), name: z.string().min(1), request: z.json() };
// Marks a call that was delivered again, or refused when that was tried. Replay checks it again.
const repeated = z.literal(true).optional();
const cassetteSchema = z.strictObject({
  format: z.literal('casewright-cassette/v1'),
  entries: z.array(z.union([
    z.strictObject({ ...call, repeated, response: z.json() }),
    z.strictObject({ ...call, repeated, error: z.string() }),
  ])),
});
export type Cassette = z.infer<typeof cassetteSchema>;
export type CassetteEntry = Cassette['entries'][number];

// Recording and replay share this middleware, so callers wrap each LLM turn or tool call once.
export interface CassetteSession {
  replaying: boolean;
  // A live call that is delivered again calls `repeat` first. Replay runs checkRepeat at the same point, and an
  // error from it stops the call either way.
  call<T>(
    kind: CassetteEntry['kind'], name: string, request: unknown, live: (repeat: () => void) => Promise<T>, checkRepeat?: () => void,
  ): Promise<T>;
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
  // Cards that start with 2 use 2221 to 2720. Other numbers of this size can be times in microseconds.
  String.raw`\b(?:222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720|[3-6]\d{3})([ -]?)\d{4}\1\d{4}\1\d{4}\b`,
  String.raw`\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b`,
].join('|'), 'gu');
// Visa with 13 digits and Diners Club with 14. Ordinary numbers are often this long, so the check digit must
// match too. Times in milliseconds start with 4 only from the year 2096.
const shortCard = /\b(?:4\d{3}([ -]?)\d{3}\1\d{3}\1\d{3}|3(?:0[0-5]|[689]\d)\d([ -]?)\d{6}\2\d{4})\b/g;

// A bearer value of any length, including after the words "token" or "token:".
const bearer = /\bBearer(?:\s*[:=]\s*|\s+)(?:token(?:\s*[:=]\s*|\s+))?\\*["']?[\w.+/~=-]+/gi;
// Private keys, authorization headers and well-known token formats, matched whole like the shared scrubber does.
const token = /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)|(?<=\bauthorization:[ \t]{0,64})Basic[ \t]+[\w.+/~=-]+|\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]*|sk-[\w-]{12,}|gh[pousr]_[\w-]+|github_pat_[\w-]+)/gi;
const basic = /\bBasic[ \t]+[\w.+/~=-]+/gi;
// A whole segment that can hold the encoded header of a JWT. The rest of the token is only looked at, so it
// can start another match.
const jwtSegment = /(?<![\w-])[\w-]{12,}(?=(\.[\w-]+\.[\w-]*))/g;
// A query parameter in a URL. Escaped separators are found once the text around them is decoded.
const query = /[?&]([^\s?&#="<>]+)=/g;
const queryValue = /[^\s&#"<>]+/y;
// In a quoted URL, only the closing quote and the URL's own separators end a value. A whole string can
// also be prose that starts with a URL, so there a line break ends it too.
const quotedQuery = /[?&]\s*([^\s?&#=]+)\s*=/g;
const quotedQueryValue = /[^&#]+/y;
const wholeQueryValue = /[^&#\r\n]+/y;
// Text that starts as an absolute, rooted or relative URL.
const leadingUrl = /^\s*(?:[a-z][a-z\d+.-]*:[\\/]|(?:https?|wss?|ftp):|[\\/](?!>)|[^\s?#]*\?(?=\S))/i;
// A query or form value, where a plus sign stands for a space. A form body can follow a quote or a line break.
const formValue = /(?:^|[?&\s"'`])[^\s?&#="'`]+=[^&#\r\n"<>]*/g;
// The part of a URL before its path. Browsers accept any slashes, or none, after the schemes named here.
const authority = /(?:\b(?:https?|wss?|ftp):[\\/]*|[\\/]{2,})((?:[^\s\\/?#"'<>]|'(?![,;:)\]}]))*)/gi;
// What can come before a protocol-relative URL, where nothing stands for the start of the text.
const startsAddress = /^$|[\s"'`<>()[\]{}=,;|&]/;
// A version after a package name, as in "(//zod@4.1.2)". Only a full version can have a suffix, and a port, path or
// query after it shows that it is a host.
const packageVersion = /[\^~]?\d{1,4}(?:(?:\.\d{1,4}){2}-[\w-]+(?:\.[\w-]+)*|(?:\.\d{1,4}){0,2})(?![\w-]|\.\w|:\d)(?![^\s\\/?#"'<>]*(?:\/|[?#]\w))/y;
// A string that starts as a URL may hold spaces and quotes in its password. A host and port is not a
// user and password when the last @ only gives a package version, as in "http://localhost:4387 runs zod@4",
// or when a loopback address is followed by a scoped package, as in "http://localhost:4387 runs @scope/name".
const leadingUser = /^\s*(?:[a-z][a-z\d+.-]*:[\\/]{2,}|(?:https?|wss?|ftp):[\\/]*(?=\S)|[\\/]{2,})(?!(?:localhost|127(?:\.\d{1,3}){3}):\d+\s(?:[^\\/?#]*\s)?@(?!localhost\/)[a-z\d][\w-]*\/[\w.-]+)(?!(?:localhost|[^\s\\/?#"'<>:]*\.[^\s\\/?#"'<>:]*):\d*[\s"'<>][^\\/?#]*(?:\s@[\w.-]+\/[\w.-]+)?@\d{1,4}(?:\.\d{1,4}){0,2}(?:-[\w.-]+)?(?:[\s"'<>,;)\]}]|[.:!?](?:\s|$)|$)[^\\/?#@]*(?:[\\/?#]|$))(?=([^\t\r\n\\/?#"'<>:]*:[^\\/?#]*)@)/i;
// A quote, or a header that carries credentials. Its value can hold spaces, separators and quotes.
const credentialHeader = /["'`]|(?<![\w-])((?:[\w-]+-)?(?:authorization|cookie2?)|x-[\w-]+)[ \t]*:[ \t]*/gi;
// The start of a header value that holds nothing private, or opens a list or object on the lines below.
// A boolean word counts as a value when it is the whole line, because header maps hide it as text too.
const emptyHeader = /[^\S\r\n]*(?:(null|true|false|undefined)|[[{])?[^\S\r\n]*/y;
// A cookie after an empty value, as in "Cookie: null; sid=...". Stopping at a colon reads each part of a line once.
const laterCookie = /;[^=:\r\n"'`]*=/y;
// A name with an optional closing quote, then a separator that may be percent-encoded.
const label = /(?<![\w.-])([\w.-]+)(\\*["'])?(?:\s*[:=]\s*|%3[AD])/gi;
// A quoted, escaped or bare value. JSON null, booleans, containers and a whole marker do not match.
const labelValue = /(?!(?:null|true|false|\[REDACTED\])(?:[\s"',;&<>}\]]|$)|[[{](?:[\s"'\\[{\]}]|$))(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\\+["'][^"'\\]*(?:\\+["'])?|[^\s"',;&<>}]+)/y;
const credentialName = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|private|secret|access)[-_ ]?key)$/i;

// Fields that name another field, such as { name: 'apiKey', value } or { key: 'apiKey', value }.
const pairName = /^(?:name|key|id|field|header)$/i;
const pairValue = /^values?$/i;
// Fields that list header names and values, as one flat list or as a list of tuples.
const headerList = /^(?:raw|request|response)?headers$/i;
// A list of table columns holds only names, so a private name there has no value beside it.
const columnList = /^columns?(?:names)?$/i;
// A line break, and what follows it when another address starts on the next line.
const lineBreaks = /[\t\r\n]+/g;
const nextAddress = /[a-z][a-z\d+.-]{0,20}:[\\/]{2}/iy;

type Span = [start: number, end: number];
// Decoded text. The character at index i starts at starts[i] in the text it was decoded from.
type Decoded = { text: string; starts: Uint32Array };

// Every HTML name for ASCII text, then every name for Latin-1 and a few common symbols, so that
// ordinary writing next to a URL can be read. Any other name counts as unreadable.
const entities = new Map(Object.entries({
  tab: '\t', newline: '\n', excl: '!', quot: '"', num: '#', dollar: '$', percnt: '%', amp: '&', apos: "'", lpar: '(', rpar: ')',
  ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', lt: '<', equals: '=', gt: '>',
  quest: '?', commat: '@', lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', hat: '^', lowbar: '_', underbar: '_',
  grave: '`', diacriticalgrave: '`', lcub: '{', lbrace: '{', verbar: '|', vert: '|', verticalline: '|', rcub: '}', rbrace: '}',
  fjlig: 'fj', ensp: ' ', emsp: ' ', thinsp: ' ', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  bull: '•', hellip: '…', euro: '€', trade: '™', larr: '←', rarr: '→', zwnj: '\u200c', zwj: '\u200d', zerowidthspace: '\u200b',
}));
for (const [i, name] of (`nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3
  acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil
  Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc
  Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml
  eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml`).split(/\s+/).entries())
  entities.set(name, String.fromCharCode(160 + i));

function entity(name: string) {
  return entities.get(name) ?? entities.get(name.toLowerCase());
}

const controls: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

// HTML allows any number of leading zeros and replaces numbers that are not characters.
function codePoint(code: number) {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
}

function percentCharacter(bytes: string) {
  try {
    return decodeURIComponent(bytes);
  } catch {
    return '\ufffd';
  }
}

type Decoder = [pattern: RegExp, decode: (match: RegExpMatchArray) => string];
const backslashes: Decoder = [/\\(?:u([\da-f]{4})|x([\da-f]{2})|([^]))/gi, ([, unicode, hex, char]) =>
  char ? controls[char] ?? char : String.fromCharCode(parseInt(unicode ?? hex, 16))];
// What is left once every known encoding is undone: a named or numeric reference that means nothing,
// a control character, or the replacement for a character that does not exist.
const unreadable = /&([a-z][a-z\d]{1,31});|&#(?!\d+;|x[\da-f]+;)\w{0,32};|\x1b(?!\[[\d;]*m)|[\0-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f\ufffd]/gi;
const encodedControl = /%(?:0[0-8bcef]|1[\da-f]|7f)/i;
const brokenPercent = /%(?![\da-f]{2})/gi;
// A path from the root of a site or a protocol-relative URL, up to its query, and the rest of a URL.
const rootedPath = /(?<![^\s"'`<>()[\]{}=,;|&])\/[^\s"'<>?#]*/g;
const restOfUrl = /[^\s"'<>]*/y;
// One character as UTF-8 bytes, or a single byte that is not part of one.
const percentBytes = /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}|%[89a-f][\da-f]/gi;
// A reference inside the name of a query parameter.
const nameReference = /(?<=[?&][^?&=]*)&#?\w*;(?=[^?&#=]*=)/y;
// Numbers and the oldest names also count without the semicolon, as they do in HTML.
const decoders: Decoder[] = [
  // Terminal colors and invisible characters, which a reader does not see and host names ignore.
  [/\x1b\[[\d;]*m|\p{Cf}/gu, () => ''],
  backslashes,
  [new RegExp(`&(?:#(\\d+);?|#x([\\da-f]+);?|(${[...entities.keys()].join('|')});|(amp|quot|lt|gt))`, 'gi'),
    ([, decimal, hex, name, legacy]) =>
      name || legacy ? entity(name ?? legacy) : codePoint(decimal ? Number(decimal) : parseInt(hex, 16))],
  [percentBytes, ([bytes]) => percentCharacter(bytes)],
  // Last, so a name or value is also checked without anything unreadable inside it.
  [unreadable, () => ''],
];

function decodeWith([pattern, decode]: Decoder, text: string): Decoded | undefined {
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

function undecoded(text: string): Decoded {
  return { text, starts: Uint32Array.from({ length: text.length + 1 }, (_, i) => i) };
}

function formSpaces(text: string): Decoded | undefined {
  const spaced = text.replace(formValue, value => value.replaceAll('+', ' '));
  return spaced === text ? undefined : undecoded(spaced);
}

// Undo one level of one encoding at a time, so an encoded separator inside a value ends the value
// only after the whole value has been seen. A form turns plus signs into spaces before it undoes the
// percent escapes, so an escaped plus sign stays one.
function decodeLayers(text: string, form = false): Decoded[] {
  const layers: Decoded[] = [];
  let starts: Uint32Array | undefined;
  for (;;) {
    let next: Decoded | undefined;
    for (const decoder of decoders) {
      if (form && decoder[0] === percentBytes) next = formSpaces(text);
      if ((next ??= decodeWith(decoder, text))) break;
    }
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

// URL parsing drops tabs and line breaks, but in prose they also end a URL. Drop each encoded one,
// and a plain one only where the text around it shows that the URL goes on.
function joinLines({ text, starts }: Decoded, original: string): Decoded | undefined {
  if (!/[\t\r\n]/.test(text)) return;
  const joined = new Uint8Array(text.length);
  for (const { 0: chunk, index } of text.matchAll(/[^ "'<>]+/g)) {
    if (!/[\t\r\n]/.test(chunk)) continue;
    const end = index + chunk.length;
    // A URL that fills a string or a quoted attribute.
    if (text[end] !== ' ' && text[index - 1] === text[end] && /^\s*(?:[a-z][a-z\d+.-]*:|[\\/?])/i.test(chunk)) joined.fill(1, index, end);
    // A parameter name, or a user part that is not a host and port. A question that ends a sentence is not a URL.
    const first = chunk.search(/[\\/:&]/);
    for (const part of chunk.matchAll(/[?&][^?&#=]*=|:[\\/]{2,}[^\\/?#:]*:(?!\d*[\t\r\n])[^\\/?#]*@/g))
      if (first >= 0 && first <= part.index) joined.fill(1, index + part.index, index + part.index + part[0].length);
  }
  // Another address on the next line is a list.
  for (const { 0: gap, index } of text.matchAll(lineBreaks))
    if (matchAt(nextAddress, text, index + gap.length)) joined.fill(0, index, index + gap.length);
  const view = decodeWith([/[\t\r\n]/g, ({ 0: gap, index }) =>
    joined[index] || /[&%]/.test(original[starts[index]]) ? '' : gap], text);
  return view && { text: view.text, starts: view.starts.map(at => starts[at]) };
}

function decoded(text: string) {
  return decodeLayers(text).at(-1)?.text ?? text;
}

function plainName(name: string) {
  return decoded(name).replace(/[\t\r\n]/g, '');
}

// Headers that carry credentials under any prefix, and the X- headers that hold a login or session.
const credentialHeaderName = /^(?:(?:[\w-]+-)?(?:authorization|cookie2?)|x-(?:[\w-]+-)?(?:auth(?:-key)?|session(?:-?id)?|credentials?))$/i;

// The one policy for names of fields, headers, pairs, labels and query parameters.
export function privateName(name: string) {
  const plain = plainName(name);
  return sensitiveSegment(plain) || credentialName.test(plain) || credentialHeaderName.test(plain);
}

function privateField(name: string, numeric: boolean) {
  // Model usage such as totalTokens is a count, not a credential.
  return privateName(name) && !(numeric && /tokens$/i.test(name));
}

// An imported name may already have a configured secret cut from it, so judge what is left.
function namesPrivateValue(fields: Array<[string, unknown]>) {
  return fields.some(([key, value]) => pairName.test(plainName(key)) && typeof value === 'string' &&
    privateName(value.replaceAll(marker, '')));
}

// Which items of a list are values of a private name, such as ["X-API-Key", value]. Outside a field of
// headers, only pairs inside another list count, because a plain list can hold just names.
function privateItems(items: unknown[], field: string, nested: boolean) {
  const list = plainName(field).replace(/[^a-z]/gi, '');
  if (columnList.test(list)) return [];
  const headers = headerList.test(list);
  const isPrivate = (name: unknown, numeric: boolean) => typeof name === 'string' && privateField(name.replaceAll(marker, ''), numeric);
  if (!nested) return headers ? items.map((item, i) => i % 2 === 1 && isPrivate(items[i - 1], typeof item === 'number')) : [];
  if (!headers && items.length !== 2) return [];
  // Judge the shared name once, because reading a long name again for each value takes quadratic time.
  const [forText, forNumbers] = [false, true].map(numeric => isPrivate(items[0], numeric));
  return items.map((item, i) => i > 0 && (typeof item === 'number' ? forNumbers : forText));
}

function matches(text: string, pattern: RegExp): Span[] {
  return Array.from(text.matchAll(pattern), match => [match.index, match.index + match[0].length]);
}

// The Luhn check digit, which every payment card number has.
function validCard(number: string) {
  const digits = Array.from(number.replace(/\D/g, ''), Number).reverse();
  return digits.reduce((sum, digit, i) => sum + (i % 2 ? digit * 2 - (digit > 4 ? 9 : 0) : digit), 0) % 10 === 0;
}

// Where the object that ends the text starts. Reading back from its last brace leaves one possible start.
function lastObjectStart(text: string) {
  let depth = 0, quoted = false;
  for (let i = text.length - 1; i >= 0; i--) {
    const char = text[i];
    if (char === '"') {
      const quote = i;
      while (text[i - 1] === '\\') i--;
      // An odd number of backslashes escapes the quote.
      if ((quote - i) % 2 === 0) quoted = !quoted;
    } else if (!quoted && /[}\]]/.test(char)) depth++;
    else if (!quoted && /[{[]/.test(char) && --depth === 0) return i;
  }
  return -1;
}

function namesAlgorithm(header: string) {
  try {
    return typeof JSON.parse(header).alg === 'string';
  } catch {
    return false;
  }
}

// Find JWTs by their decoded header, which can hold whitespace around its opening brace. Host and file names can
// look like a token, so the header must be an object that names an algorithm. Other text can run into its start.
// Four characters encode three bytes, so decoding from each of four offsets reads every start in linear time.
function jwtSpans(text: string) {
  const spans: Span[] = [];
  for (const { 0: segment, 1: rest, index } of text.matchAll(jwtSegment))
    for (let offset = 0; offset < 4; offset++) {
      const header = Buffer.from(segment.slice(offset), 'base64url').toString('latin1').trimEnd();
      if (!header.endsWith('}')) continue;
      const brace = lastObjectStart(header);
      if (brace < 0 || !namesAlgorithm(header.slice(brace))) continue;
      const start = header.slice(0, brace).trimEnd().length;
      spans.push([index + offset + Math.floor(start / 3) * 4, index + segment.length + rest.length]);
    }
  return spans;
}

function personalSpans(text: string) {
  return [...matches(text, personalData), ...matches(text, shortCard).filter(([start, end]) => validCard(text.slice(start, end)))];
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
    if (!privateName(name) && (quote || !credential)) continue;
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

// Remove the whole value up to the end of the line, or to the quote that closes the text around the header.
function headerSpans({ text, starts }: Decoded, original: string) {
  const spans: Span[] = [];
  const open = new Set<string>();
  const spelling = (at: number) => text[at] + original.slice(starts[at], starts[at + 1]);
  const ends = (at: number) => at >= text.length || /[\r\n]/.test(text[at]) || (/["'`]/.test(text[at]) && open.has(spelling(at)));
  credentialHeader.lastIndex = 0;
  for (let match; (match = credentialHeader.exec(text)); ) {
    const { 1: name, index } = match;
    if (!name) {
      const quote = spelling(index);
      // An apostrophe inside a word does not open anything.
      if (!open.delete(quote) && !(text[index] === "'" && /\w/.test(text.charAt(index - 1)))) open.add(quote);
      continue;
    }
    if (!privateName(name)) continue;
    const start = emptyHeader.lastIndex = credentialHeader.lastIndex;
    const [empty, literal] = emptyHeader.exec(text);
    let end = start + empty.length;
    // Decide this before reading the rest of the line, so a line of empty headers is not read again for each one.
    if (ends(end) && !/^(?:true|false)$/.test(literal)) continue;
    if (literal && /[,;}\]]/.test(text[end]) && !matchAt(laterCookie, text, end)) continue;
    while (!ends(end)) end++;
    spans.push([start, end]);
    credentialHeader.lastIndex = end;
  }
  return spans;
}

function querySpans(text: string, names = query, values = queryValue) {
  const spans: Span[] = [];
  names.lastIndex = 0;
  for (let match; (match = names.exec(text)); ) {
    // Continue right after an ordinary parameter, because its value can hold another URL.
    // The last name counts when an encoded address is part of the match, such as "next%3D/a%3Fkey".
    if (match[1].search(brokenPercent) < 0 && !privateName(decoded(match[1]).split(/[?&=]/).at(-1))) continue;
    const start = values.lastIndex = names.lastIndex;
    if (!values.test(text)) continue;
    names.lastIndex = values.lastIndex;
    spans.push([start, names.lastIndex]);
  }
  return spans;
}

// The whole text, and each quoted value in it. A quote ends a value only when it is spelled like the
// one that opened it, so an escaped or encoded quote inside the value does not. A value can be cut short.
function boundedValues({ text, starts }: Decoded, original: string): Span[] {
  const values: Span[] = [[0, text.length]];
  const opened = new Map<string, number>();
  for (const { 0: quote, index } of text.matchAll(/["'`]/g)) {
    const spelling = quote + original.slice(starts[index], starts[index + 1]);
    const start = opened.get(spelling);
    if (start !== undefined) values.push([start, index]);
    opened.set(spelling, index + 1);
  }
  for (const start of opened.values()) values.push([start, text.length]);
  return values;
}

function boundedQuerySpans(text: string, values: Span[]) {
  return values.flatMap(([from, to], i) => {
    const value = text.slice(from, to);
    if (!leadingUrl.test(value)) return [];
    return querySpans(value, quotedQuery, i ? quotedQueryValue : wholeQueryValue).map(([start, end]): Span => [from + start, from + end]);
  });
}

// Either part can hold a token, so remove both. The last @ ends them, as it does in URL parsing.
function userSpans(text: string, values: Span[]): Span[] {
  const spans: Span[] = [];
  for (const [from, to] of values) {
    const leading = leadingUser.exec(text.slice(from, to));
    if (leading) spans.push([from + leading[0].length, from + leading[0].length + leading[1].length]);
  }
  for (const { 0: match, 1: part, index } of text.matchAll(authority)) {
    const start = index + match.length - part.length;
    const user = part.slice(0, Math.max(0, part.lastIndexOf('@')));
    // Without a scheme, two slashes can also be part of a path such as "lib//demo@1", or start a comment such as "//zod@4".
    const relative = startsAddress.test(text.charAt(index - 1)) && !matchAt(packageVersion, text, start + user.length + 1);
    if (user && (user.includes(':') || relative || /:[\\/]*$/.test(text.slice(Math.max(0, start - 8), start)))) spans.push([start, start + user.length]);
  }
  return spans;
}

// Parts of a URL that cannot be read could hide anything, so remove the whole URL.
function unreadableSpans({ text, starts }: Decoded, original: string, values: Span[]): Span[] {
  const spans: Span[] = [];
  // Percent escapes for "&" or ";" are query data, not markup. They still hide part of a parameter name.
  function hides(reference: string, at: number) {
    const encoded = [at, at + reference.length - 1].some(i => original[starts[i]] === '%');
    return !encoded || matchAt(nameReference, text, at) !== undefined;
  }
  // A percent sign that was itself escaped, as in "100%25", is an ordinary character of the path.
  function invalidEscape(start: number, url: string) {
    const path = url.slice(0, url.search(/[?#\s]|$/));
    return Array.from(path.matchAll(brokenPercent)).some(({ index: at }) =>
      !/(?:%|;|25)25$/.test(original.slice(starts[start + at], starts[start + at + 1])));
  }
  function check(index: number, end: number) {
    const chunk = text.slice(index, end);
    const scheme = chunk.search(/[a-z][a-z\d+.-]{0,20}:[\\/]{2}|\b(?:https?|wss?|ftp):/i);
    const query = chunk.indexOf('?');
    if (scheme < 0 && (query < 0 || !chunk.includes('=', query))) return;
    const url = chunk.slice(Math.max(0, scheme));
    const start = index + chunk.length - url.length;
    if (encodedControl.test(url) || invalidEscape(start, url) || Array.from(url.matchAll(unreadable)).some(({ 0: found, 1: name, index: at }) =>
      found[0] === '&' ? !(name && entity(name)) && hides(found, start + at) : true))
      spans.push([start, end]);
  }
  // An encoded space, or any other percent-encoded character, is part of the URL and does not end it.
  const bounded = text.replace(/[ \t\r\n\u00a0"'<>]/g, (char, at) => {
    const spelled = original[starts[at]];
    return spelled === '%' || (/[ \u00a0]/.test(char) && /[&\\]/.test(spelled)) ? '_' : char;
  });
  for (const { 0: chunk, index } of bounded.matchAll(/[^ \t\r\n\u00a0"'<>]+/g)) check(index, index + chunk.length);
  // Skip what an earlier match already removed, so the rest of a URL is read only once.
  let removed = 0;
  for (const { 0: path, index } of bounded.matchAll(rootedPath)) {
    const end = index + path.length;
    if (index < removed || !invalidEscape(index, text.slice(index, end))) continue;
    removed = end + matchAt(restOfUrl, bounded, end).length;
    spans.push([index, removed]);
  }
  // A quoted URL can hold plain spaces as well. The first value is the whole text, which can be prose.
  for (const [from, to] of values.slice(1)) if (leadingUrl.test(text.slice(from, to))) check(from, to);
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

// A list has only the numbered names that readContainer gave it.
function isList(fields: Loose['fields']) {
  return fields.every(([name], i) => name === String(i));
}

function toValue({ value, fields }: Loose): unknown {
  if (!fields) return typeof value === 'string' ? decoded(value) : value;
  if (isList(fields)) return fields.map(([, child]) => toValue(child));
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
    const inner = decodeWith(backslashes, value);
    const found = inner ? toOriginal(embeddedSpans(inner.text), inner) : embeddedSpans(value);
    for (const [from, to] of found) spans.push([start + from, start + to]);
  }
  function visit(node: Loose, shared: unknown, hidden: boolean, field = '', nested = false) {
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
    const list = isList(fields);
    const items = list ? privateItems(fields.map(([, child]) => child.value), field, nested) : [];
    for (const [i, [name, child, key]] of fields.entries()) {
      if (key) scanString(key);
      visit(child, shared?.[scrubText(name, emptyReport())],
        hidden || privateField(name, typeof child.value === 'number') || (pair && pairValue.test(plainName(name))) || items[i],
        list ? field : name, list);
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

function privateSpans(layer: Decoded, original: string, secrets: string[]): Span[] {
  const { text } = layer;
  const values = boundedValues(layer, original);
  return [
    ...secretSpans(text, secrets), ...labeledSpans(text), ...headerSpans(layer, original), ...embeddedSpans(text),
    ...querySpans(text), ...boundedQuerySpans(text, values), ...userSpans(text, values), ...unreadableSpans(layer, original, values),
    ...matches(text, bearer), ...matches(text, token), ...jwtSpans(text), ...personalSpans(text),
    // "Basic" is also an ordinary word, so let the shared scrubber decide.
    ...matches(text, basic).filter(([start, end]) => scrubText(text.slice(start, end), emptyReport()).startsWith(marker)),
    // Existing markers take part, so a secret such as "RED" cannot split them.
    ...matches(text, /\[REDACTED\]/g),
  ];
}

// Find everything in the original text before replacing any of it. Replacing one match first could
// rename a label or split a credential or secret, and leave the rest of it behind.
function redactFragments(text: string, options: ScrubOptions, report: ScrubReport) {
  const layers = [undecoded(text), ...decodeLayers(text)];
  if (layers.some(layer => formSpaces(layer.text))) layers.push(...decodeLayers(text, true));
  const spans = layers.flatMap(layer => [layer, joinLines(layer, text)]).filter(Boolean)
    .flatMap(layer => toOriginal(privateSpans(layer, text, options.secrets), layer)).sort((a, b) => a[0] - b[0]);
  let output = '', end = 0;
  for (const [start, stop] of spans) {
    if (!end || start >= end) output += text.slice(end, start) + marker;
    end = Math.max(end, stop);
  }
  return scrubText(output + text.slice(end), report, options);
}

// Whether text that need not be JSON holds a credential or personal data, by the rules above.
// A value that is already a marker is not one. Text that cannot be read counts, because it could hide anything.
// The extra check also reads the text at each level of decoding.
export function holdsPrivateValue(text: string, extraCheck: (text: string) => boolean): boolean {
  try {
    return [undecoded(text), ...decodeLayers(text)].some(layer => {
      if (extraCheck(layer.text)) return true;
      const values = boundedValues(layer, text);
      return [
        ...labeledSpans(layer.text), ...headerSpans(layer, text), ...embeddedSpans(layer.text), ...querySpans(layer.text),
        ...boundedQuerySpans(layer.text, values), ...userSpans(layer.text, values), ...personalSpans(layer.text),
      ].some(([start, end]) => layer.text.slice(start, end) !== marker);
    });
  } catch {
    return true;
  }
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
function redactValue(value: unknown, shared: unknown, options: ScrubOptions, report: ScrubReport, hidden = false, field = '', nested = false): unknown {
  if (shared === marker || (hidden && (typeof value === 'string' || typeof value === 'number'))) return marker;
  if (typeof value === 'string') return redactText(value, options, report);
  if (typeof value === 'number' && (secretSpans(String(value), options.secrets).length ||
    (Number.isSafeInteger(value) && personalSpans(String(value)).length))) return marker;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = privateItems(value, field, nested);
    return value.map((item, i) => redactValue(item, shared?.[i], options, report, hidden || items[i], field, true));
  }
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
    const isPrivate = privateField(original, typeof child === 'number') || (pair && pairValue.test(plainName(key)));
    return [name, redactValue(child, shared?.[scrubText(key, emptyReport())], options, report, hidden || isPrivate, original)];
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
  // JSON turns these numbers into null, which would record or match a different value.
  const text = JSON.stringify(input, (_, value) => {
    if ((typeof value === 'number' || value instanceof Number) && !Number.isFinite(Number(value)))
      throw new Error('Cassette values must be finite numbers.');
    return value;
  });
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
    async call(kind, name, request, live, checkRepeat) {
      // Reserve the slot before awaiting so concurrent calls keep the order they started in.
      const entry: Record<string, unknown> = { kind };
      entries.push(entry);
      entry.name = clean(name);
      entry.request = clean(request);
      let response: Awaited<ReturnType<typeof live>>;
      try {
        response = await live(() => {
          // Marked before the check, so replay also repeats a refusal.
          entry.repeated = true;
          checkRepeat?.();
        });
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
    async call<T>(kind, name, request, _live, checkRepeat) {
      if (failure) throw failure;
      let entry: CassetteEntry;
      try {
        entry = nextEntry(kind, name, request);
        if (entry.repeated) {
          if (!checkRepeat) throw new Error(`Cassette mismatch at call ${played}: this call cannot be repeated.`);
          checkRepeat();
        }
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

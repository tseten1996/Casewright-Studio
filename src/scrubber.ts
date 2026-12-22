import { configuredSecrets, credentialValue, hasCredential, isFieldValueAction, sensitiveSegment } from './sensitive.js';

export type ScrubKind = 'auth-header' | 'cookie' | 'token' | 'env-secret' | 'fill-value' | 'storage-value' | 'url-param';
export type ScrubFlag = { path: string; reason: 'screenshot' | 'video' | 'binary' | 'unparsed' };
export type ScrubReport = { redactions: Partial<Record<ScrubKind, number>>; flagged: ScrubFlag[]; reviewRequired: boolean };
export type ScrubOptions = { secrets?: string[] };

const marker = '[REDACTED]';

export function emptyReport(): ScrubReport {
  return { redactions: {}, flagged: [], reviewRequired: false };
}

export function secretsFromEnv(names: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!Array.isArray(names) || names.length > 32 ||
      names.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)))
    throw new Error('Invalid secret names.');
  return [...new Set([...configuredSecrets(), ...names.map(name => env[name]).filter(Boolean)])];
}

function redact(report: ScrubReport, kind: ScrubKind) {
  report.redactions[kind] = (report.redactions[kind] ?? 0) + 1;
  return marker;
}

function checkSize(bytes: number) {
  if (bytes >= 64 * 1024 * 1024) throw new Error('Artifact too large.');
}

// Validate even subtrees that will be replaced wholesale.
function validateJson(input: unknown) {
  let bytes = 0;
  function check(value: unknown, depth: number) {
    checkSize(bytes += typeof value === 'string' ? Buffer.byteLength(value) + 2 : 1);
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
    if (typeof value !== 'object' || ![Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value)))
      throw new Error('Unsupported artifact.');
    if (depth > 64) throw new Error('Artifact too deep.');
    for (const key of Object.keys(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !('value' in property)) throw new Error('Unsupported artifact.');
      checkSize(bytes += Buffer.byteLength(key));
      check(property.value, depth + 1);
    }
  }
  check(input, 1);
}

export function scrubText(text: string, report: ScrubReport, options: ScrubOptions = {}): string {
  checkSize(Buffer.byteLength(text));
  const secrets = options.secrets?.filter(s => typeof s === 'string' && s.length >= 8 && s !== marker) ?? [];
  for (const secret of secrets.sort((a, b) => b.length - a.length))
    text = text.split(marker).map(part => part.replaceAll(secret, () => redact(report, 'env-secret'))).join(marker);
  const token = () => redact(report, 'token');
  text = text.replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, token)
    .replace(/\b(Bearer|Basic)[ \t]+([\w.+/~=-]+)/gi, (match, scheme, value, offset, source) => {
      const header = /\bauthorization:[ \t]*$/i.test(source.slice(Math.max(0, offset - 64), offset));
      if (header || credentialValue(value)) return token();
      if (scheme.toLowerCase() === 'basic')
        return Buffer.from(value, 'base64').includes(':') ? token() : match;
      // Short opaque bearer tokens are also valid in a standalone credential or a list of schemes.
      return (offset === 0 && match.length === source.length) ||
        /^[ \t]+(?:Basic|Bearer)[ \t]+/i.test(source.slice(offset + match.length)) ? token() : match;
    })
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]*|sk-[\w-]{12,}|gh[pousr]_[\w-]+|github_pat_[\w-]+)/gi, token);
  // Advance past a value only when removing it. A safe attribute can contain a sensitive URL.
  const assignment = /(?<![\w.-])([\w.-]+)["']?\s*[:=]\s*/g;
  const field = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'&,;<>}]+/y;
  let output = '', start = 0;
  for (let match; (match = assignment.exec(text)); ) {
    const name = match[1];
    if (!sensitiveSegment(name) && !hasCredential(name + '=x')) continue;
    field.lastIndex = assignment.lastIndex;
    const raw = field.exec(text)?.[0];
    if (!raw) continue;
    const quote = /^["']/.test(raw) ? raw[0] : '';
    const value = quote ? raw.slice(1, -1) : raw;
    const password = quote === '"' && /^(?:password|passwd|pwd)"\s*:/i.test(match[0]);
    const scrubbedQuery = /[?&]/.test(text[match.index - 1]) && value.startsWith(marker + '#');
    if (value === marker || scrubbedQuery || (!password && !credentialValue(value))) continue;
    output += text.slice(start, assignment.lastIndex) + quote + token() + quote;
    start = assignment.lastIndex = field.lastIndex;
  }
  return output + text.slice(start);
}

export function scrubHtml(html: unknown, options?: ScrubOptions) {
  if (typeof html !== 'string') throw new Error('Unsupported artifact.');
  const report = emptyReport();
  const cleaned = scrubText(html, report, options);
  if (/<(?:img|picture)\b|data:image\//i.test(html)) flag(report, 'html', 'screenshot');
  if (/<video\b|data:video\//i.test(html)) flag(report, 'html', 'video');
  return { html: cleaned, report };
}

function headerKind(name: string): ScrubKind | undefined {
  if (/^(?:cookie|set-cookie)$/i.test(name)) return 'cookie';
  if (/^proxy-authorization$/i.test(name) || sensitiveSegment(name)) return 'auth-header';
}

function fieldKind(group: string, key: string, name: string): ScrubKind | undefined {
  if (group === 'headers') return headerKind(key === 'value' ? name : key);
  if (key !== 'value') return;
  if (group === 'cookies') return 'cookie';
  if (group === 'localStorage') return 'storage-value';
  if ((group === 'queryString' || group === 'params') && sensitiveSegment(name)) return 'url-param';
}

function flag(report: ScrubReport, path: string, reason: ScrubFlag['reason']) {
  report.flagged.push({ path, reason });
  report.reviewRequired = true;
}

function scrubObject(input: unknown, report: ScrubReport, options?: ScrubOptions, path = 'artifact'): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Unsupported artifact.');

  validateJson(input);
  const media = new Set<ScrubFlag['reason']>();
  function visit(value: unknown, group: string): unknown {
    if (typeof value === 'string') {
      if (/^(screencast-frame|screenshot|image)$|^(?:data:)?image\/|\.(png|jpe?g|gif|webp|svg)(?:$|[?#])/i.test(value))
        media.add('screenshot');
      if (/^video$|^(?:data:)?video\/|\.(webm|mp4|mov)(?:$|[?#])/i.test(value)) media.add('video');
      if (group === 'url') value = value.replace(/([?&])([^?&#=]+)=([^&#]*)/g,
        (match, sep, name, raw) => raw !== marker && sensitiveSegment(name)
          ? sep + name + '=' + redact(report, 'url-param') : match);
      return scrubText(value as string, report, options);
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => visit(item, group));
    const obj = value as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name : '';
    const field = [obj.method, obj.apiName, obj.action, obj.type].some(label => {
      if (typeof label !== 'string') return false;
      const action = label.slice(label.lastIndexOf('.') + 1);
      return isFieldValueAction(action) || ['type', 'press', 'pressSequentially'].includes(action);
    });
    const privateInput = (typeof obj.type === 'string' && /^password$/i.test(obj.type)) ||
      sensitiveSegment(name) || (typeof obj.id === 'string' && sensitiveSegment(obj.id));
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      const fill = (group === 'fieldParams' && (key === 'value' || key === 'text')) ||
        (privateInput && (key === 'value' || key === '__playwright_value_'));
      const kind = fieldKind(group, key, name) ?? (fill ? 'fill-value' : undefined);
      const urlHeader = group === 'headers' && /^(referer|location)$/i.test(key === 'value' ? name : key);
      const next = urlHeader ? 'url' : field && key === 'params' ? 'fieldParams' : key;
      const cleaned = kind && child !== marker ? redact(report, kind) : visit(child, next);
      return [scrubText(key, report, options), cleaned];
    }));
  }
  const result = visit(input, '');
  for (const reason of media) flag(report, path, reason);
  return result;
}

export function scrubHar(input: unknown, options?: ScrubOptions) {
  const report = emptyReport();
  return { har: scrubObject(input, report, options), report };
}

export function scrubStorageState(input: unknown, options?: ScrubOptions) {
  const report = emptyReport();
  return { state: scrubObject(input, report, options), report };
}

export function scrubTraceEvents(ndjson: unknown, options?: ScrubOptions) {
  if (typeof ndjson !== 'string') throw new Error('Unsupported artifact.');
  const report = emptyReport();
  checkSize(Buffer.byteLength(ndjson));
  const records = ndjson.split('\n', 200002);
  if (records.at(-1) === '') records.pop();
  if (records.length > 200000) throw new Error('Too many trace lines.');
  const lines: string[] = [];
  for (const [index, line] of records.entries()) {
    if (!line.trim()) continue;
    const path = 'line ' + (index + 1);
    let event: unknown;
    try { event = JSON.parse(line); }
    catch { flag(report, path, 'unparsed'); continue; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      flag(report, path, 'unparsed');
      continue;
    }
    lines.push(JSON.stringify(scrubObject(event, report, options, path)));
  }
  return { text: lines.join('\n'), report };
}

export function mergeReports(...reports: ScrubReport[]): ScrubReport {
  const result = emptyReport();
  for (const report of reports) {
    for (const kind of Object.keys(report.redactions) as ScrubKind[])
      result.redactions[kind] = (result.redactions[kind] ?? 0) + report.redactions[kind];
    for (const { path, reason } of report.flagged) flag(result, path, reason);
  }
  return result;
}

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { request as playwrightRequest } from '@playwright/test';
import { z } from 'zod';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';
import { checkLocalUrl } from './local-runner.js';
import { type ApprovedFaults, InjectedFault, type InjectedRecord, withFaultInjection } from './resilience.js';
import { validateScenario } from './scenario.js';
import { sensitiveSegment } from './sensitive.js';

type Json = z.infer<ReturnType<typeof z.json>>;
type Value = string | number | boolean;

// {{order}} is a value that an earlier step extracted. {{env.NAME}} is a credential that the host supplies.
const placeholder = /\{\{(env\.[A-Z][A-Z0-9_]{1,63}|[a-z][A-Za-z0-9]{0,31})\}\}/g;
const whole = new RegExp(`^${placeholder.source}$`);

// Hidden and reordering characters could make approved text differ from what a person read.
const hiddenCharacters = /[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const name = z.string().max(160).refine(value => value.trim() !== '' && !value.includes('\n') && !hiddenCharacters.test(value));

const specSchema = z.strictObject({
  format: z.literal('casewright-api-scenario/v1'),
  steps: z.array(z.strictObject({
    name,
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
    path: z.string().max(2000),
    // The HTTP client sets the refused names itself.
    headers: z.record(z.string().max(100).regex(/^(?!(?:host|connection|content-length|transfer-encoding)$)[a-z][\w-]*$/i), z.string().max(4000))
      .refine(headers => new Set(Object.keys(headers).map(key => key.toLowerCase())).size === Object.keys(headers).length)
      .optional(),
    body: z.union([z.record(z.string(), z.json()), z.array(z.json())]).optional(),
    status: z.int().min(100).max(599),
    // Sends the request twice and expects the same status and body.
    idempotent: z.boolean().optional(),
    // validateAssertions checks these. Paths point into { status, headers, body }.
    assertions: z.array(z.custom<ScenarioAssertion>()).optional(),
    // Names a value for later steps by its path in the same object.
    extract: z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/), z.string().max(500)).optional(),
  }).refine(({ method, body }) => body === undefined || !['GET', 'HEAD'].includes(method))).min(1).max(50),
});

export type ApiScenarioSpec = z.infer<typeof specSchema>;
type ApiStep = ApiScenarioSpec['steps'][number];

const responsePath = /^\/(?:status$|headers\/|body(?:\/|$))/;

// The private-name policy of src/cassette.ts, which does not export it. A test compares the two.
const credentialName = /(?:password|passwd|passphrase|passcode|pwd|token|secret|(?:api|private|secret|access)[-_ ]?key)$/i;
const credentialHeaderName = /^(?:(?:[\w-]+-)?(?:authorization|cookie2?)|x-(?:[\w-]+-)?(?:auth(?:-key)?|session(?:-?id)?|credentials?))$/i;

function privateName(name: string) {
  return sensitiveSegment(name) || credentialName.test(name) || credentialHeaderName.test(name);
}

function placeholdersIn(text: string) {
  return [...text.matchAll(placeholder)].map(match => match[1]);
}

function checkText(field: string, text: string, sensitiveField = false) {
  const literal = text.replace(placeholder, '');
  if (/\{\{|\}\}/.test(literal) || hiddenCharacters.test(literal))
    throw new Error(`${field} has an unsupported placeholder or hidden character.`);
  checkSecrets(literal, [field]);
  // An ordinary-looking password has no pattern to detect, so judge it by its name.
  if (sensitiveField && !/^(?:(?:Bearer|Basic) *)?$/i.test(literal))
    throw new Error(`${field} states a possible credential. Use an {{env.NAME}} placeholder.`);
}

function checkBody(field: string, value: Json, sensitiveField = false) {
  if (typeof value === 'string') return checkText(field, value, sensitiveField);
  if (typeof value === 'number' && sensitiveField)
    throw new Error(`${field} states a possible credential. Use an {{env.NAME}} placeholder.`);
  if (value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    checkText(field, key);
    if (placeholdersIn(key).length) throw new Error(`${field} has a placeholder in a field name.`);
    checkBody(field, item, sensitiveField || privateName(key));
  }
}

function checkPath(field: string, path: string) {
  const sample = path.replace(placeholder, 'x');
  const url = URL.parse('http://127.0.0.1' + sample);
  // A browser-style parser would rewrite dot segments and backslashes, so accept only an address that stays as written.
  if (!/^\/(?!\/)[\w.~!@:+,=%/-]*(?:\?[\w.~!@:+,=%/&-]*)?$/.test(sample) || !url || url.pathname + url.search !== sample)
    throw new Error(`${field} must be a plain path with an optional query.`);
  if (placeholdersIn(path).some(variable => variable.startsWith('env.')))
    throw new Error(`${field} cannot hold a credential.`);
  let decoded: string;
  try {
    decoded = decodeURIComponent(sample);
  } catch {
    throw new Error(`${field} contains invalid percent encoding.`);
  }
  checkSecrets(decoded, [field]);
  if ([...decoded.split('?')[0].split('/'), ...url.searchParams.keys()].some(privateName))
    throw new Error(`${field} contains a possible credential.`);
}

// An exported test would hold the expected value, so only the form of a private response header can be checked.
function checkHeaderAssertion(field: string, assertion: ScenarioAssertion) {
  const [, source, header] = assertion.path.split('/');
  if (source !== 'headers' || !privateName(header)) return;
  if (assertion.check !== 'schema' || /"(?:const|enum|pattern)":/.test(JSON.stringify(assertion.schema)))
    throw new Error(`${field} states a possible credential. Check a private header only with a schema that has no literal value.`);
}

function requestTexts({ path, headers = {}, body }: ApiStep) {
  return [path, ...Object.values(headers), JSON.stringify(body ?? null)];
}

function credentialNames(steps: ApiStep[]) {
  return [...new Set(steps.flatMap(requestTexts).flatMap(placeholdersIn)
    .filter(variable => variable.startsWith('env.')).map(variable => variable.slice('env.'.length)))];
}

export function validateApiSpec(input: unknown): ApiScenarioSpec {
  let copy: unknown;
  try {
    // Zod drops __proto__, which would hide it from the reviewer.
    copy = JSON.parse(JSON.stringify(input), (key, value) => {
      if (key === '__proto__') throw new Error('Unsupported key');
      return value;
    });
  } catch {
    throw new Error('API specification must be JSON data.');
  }
  const result = specSchema.safeParse(copy);
  if (!result.success) {
    // Zod can quote unknown keys, so name only the step.
    const [, index] = result.error.issues[0].path;
    throw new Error(`API specification${typeof index === 'number' ? ` steps[${index}]` : ''} has a missing, unsupported or unknown field.`);
  }
  const known = new Set<string>();
  for (const [i, step] of result.data.steps.entries()) {
    const field = (key: string) => `steps[${i}].${key}`;
    checkSecrets(step.name, [field('name')]);
    checkPath(field('path'), step.path);
    for (const [header, value] of Object.entries(step.headers ?? {}))
      checkText(field('headers'), value, privateName(header));
    if (step.body) checkBody(field('body'), step.body);
    if (step.assertions) step.assertions = validateAssertions(step.assertions);
    const extracted = Object.entries(step.extract ?? {});
    // validateAssertions also checks the form of each path.
    validateAssertions(extracted.map(([, path]) => ({ check: 'schema', path, schema: {} })));
    if (![...(step.assertions ?? []).map(({ path }) => path), ...extracted.map(([, path]) => path)].every(path => responsePath.test(path)))
      throw new Error(`Paths in steps[${i}] must start with /status, /headers or /body.`);
    step.assertions?.forEach(assertion => checkHeaderAssertion(field('assertions'), assertion));
    if (requestTexts(step).flatMap(placeholdersIn).some(variable => !variable.startsWith('env.') && !known.has(variable)))
      throw new Error(`steps[${i}] uses a value that no earlier step extracts.`);
    for (const [variable] of extracted) {
      // An exported test keeps the values in an object, where names such as "constructor" are taken.
      if (known.has(variable) || variable in {}) throw new Error(`steps[${i}] extracts a value whose name is already used.`);
      known.add(variable);
    }
  }
  return result.data;
}

export function apiSpecDigest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(validateApiSpec(input))).digest('hex');
}

export type ApiTarget = {
  // Comes from the server configuration, never from a scenario.
  origin: string;
  // Take both digests from the stored human approvals. Never compute them from the input being used.
  // The scenario digest does not cover the specification, so it needs its own approval.
  approved: { scenario: string | undefined; spec: string | undefined };
};

// Every run and export starts here, so neither can skip an approval or reach another origin.
function checkApproved(scenarioInput: unknown, specInput: unknown, { origin, approved }: ApiTarget) {
  if (!approved?.scenario) throw new Error('Review and approve this scenario before running or exporting it.');
  if (!approved.spec) throw new Error('Review and approve this API specification before running or exporting it.');
  const scenario = validateScenario(scenarioInput, approved.scenario);
  if (scenario.kind !== 'api') throw new Error('Only an API scenario has requests to send.');
  const spec = validateApiSpec(specInput);
  if (apiSpecDigest(spec) !== approved.spec)
    throw new Error('The API specification changed after approval. Review and approve this version.');
  const { title, url, method, status } = scenario.payload;
  checkLocalUrl(url, origin);
  const [first] = spec.steps;
  if (new URL(url).pathname !== first.path.split('?')[0] || method !== first.method || status !== first.status)
    throw new Error('The first step must have the method, path and status of the scenario.');
  return { title, steps: spec.steps };
}

function impliedAssertions({ status, idempotent }: ApiStep): ScenarioAssertion[] {
  return [
    { check: 'equals', path: '/status', value: status },
    ...(idempotent ? [{ check: 'equals', path: '/idempotent', value: true } as const] : []),
  ];
}

function valueAt(value: unknown, pointer: string): unknown {
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) || (Array.isArray(value) && !/^\d+$/.test(key)))
      return undefined;
    value = value[key as keyof typeof value];
  }
  return value;
}

// An empty value or one of only dots would change which address a path names.
function usable(value: unknown): value is Value {
  return typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && /[^.]/.test(value));
}

// Repeats each approved assertion instead of its diff, because a diff can quote private response data.
export type ApiStepReport = Pick<ApiStep, 'name' | 'method' | 'path'> & {
  status?: number; passed: boolean; assertions: (ScenarioAssertion & { passed: boolean })[];
};
export type ApiScenarioResult = { passed: boolean; message?: string; steps: ApiStepReport[]; faults?: InjectedRecord[] };

export type ApiRunOptions = ApiTarget & {
  // Values for the {{env.NAME}} placeholders that the host chose to share with this application.
  credentials?: Record<string, string>;
  // Faults to apply between this runner and the application.
  faults?: ApprovedFaults;
};

const malformedJson = new Error('returned malformed JSON.');

// Client and parser errors can quote request headers and response text, so name only a known connection failure.
function requestProblem(error: unknown) {
  if (error === malformedJson) return malformedJson.message;
  const code = /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT)\b/.exec(String((error as Error)?.message))?.[0];
  return `could not run${code ? ` (${code})` : ''}.`;
}

function parseBody(text: string, contentType = '') {
  if (!text) return null;
  if (!/\bjson\b/i.test(contentType)) return text;
  try {
    return JSON.parse(text);
  } catch {
    throw malformedJson;
  }
}

// Answers as a proxy in front of the application would.
function injectedReply(error: unknown) {
  if (!(error instanceof InjectedFault)) throw error;
  const { status, retryAfter, message } = error;
  return {
    status, body: { error: message },
    headers: { 'content-type': 'application/json', ...(retryAfter !== undefined && { 'retry-after': String(retryAfter) }) },
  };
}

export async function runApiScenario(
  scenarioInput: unknown, specInput: unknown, options: ApiRunOptions, signal?: AbortSignal,
): Promise<ApiScenarioResult> {
  const { steps } = checkApproved(scenarioInput, specInput, options);
  const { origin, credentials = {} } = options;
  const faults = options.faults && withFaultInjection(options.faults, { origin, targets: { http: steps.map(step => step.name) } }, signal);
  const values = new Map<string, Value>();
  for (const key of credentialNames(steps)) {
    if (!Object.hasOwn(credentials, key) || !credentials[key]) throw new Error(`Provide a value for ${key} before running this scenario.`);
    values.set(`env.${key}`, credentials[key]);
  }

  const fill = (text: string, encode: (value: Value) => string = String) =>
    text.replace(placeholder, (_, variable) => encode(values.get(variable)));
  function fillBody(value: Json): Json {
    if (typeof value === 'string') return whole.test(value) ? values.get(whole.exec(value)[1]) : fill(value);
    if (Array.isArray(value)) return value.map(fillBody);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillBody(item)]));
  }

  const context = await playwrightRequest.newContext();
  const stop = () => { context.dispose().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });

  async function request({ path, method, headers = {}, body }: ApiStep) {
    const url = origin + fill(path, encodeURIComponent);
    checkLocalUrl(url, origin);
    const response = await context.fetch(url, {
      method, maxRedirects: 0,
      headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, fill(value)])),
      data: body && fillBody(body),
    });
    const received = response.headers();
    return { status: response.status(), headers: received, body: parseBody(await response.text(), received['content-type']) };
  }

  const send = (step: ApiStep) => faults
    ? faults.call('http', step.name, () => request(step)).catch(injectedReply) : request(step);

  // Returns the reason for a failure.
  async function runStep(step: ApiStep, report: ApiStepReport): Promise<string | undefined> {
    const response = await send(step);
    report.status = response.status;
    const { status, body } = step.idempotent ? await send(step) : response;
    const idempotent = isDeepStrictEqual([status, body], [response.status, response.body]);
    // The engine limits each call, so the implied checks must not use up what the reviewer may write.
    report.assertions = [impliedAssertions(step), step.assertions ?? []].flatMap(assertions =>
      evaluateAssertions({ ...response, idempotent }, assertions).map(({ passed }, i) => ({ ...assertions[i], passed })));
    const failed = report.assertions.find(result => !result.passed);
    if (failed) {
      return failed === report.assertions[0]
        ? `expected status ${step.status}, received ${response.status}.` : `failed at ${failed.path}.`;
    }
    for (const [variable, path] of Object.entries(step.extract ?? {})) {
      const value = valueAt(response, path);
      if (!usable(value)) return `has no usable value for {{${variable}}} at ${path}.`;
      values.set(variable, value);
    }
  }

  const reports: ApiStepReport[] = [];
  let message: string | undefined;
  try {
    for (const step of steps) {
      if (signal?.aborted) break;
      const { name, method, path } = step;
      const report: ApiStepReport = { name, method, path, passed: false, assertions: [] };
      reports.push(report);
      const problem = await runStep(step, report).catch(requestProblem);
      report.passed = !problem;
      if (problem) {
        message = `Step "${name}" ${problem}`;
        break;
      }
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    await context.dispose();
  }
  const passed = reports.length === steps.length && reports.every(report => report.passed);
  return { passed, ...(message && { message }), steps: reports, ...(faults && { faults: faults.injected }) };
}

// Each helper repeats what the runner does, because an exported test cannot import Casewright.
const sendHelper = String.raw`async function send(request: APIRequestContext, path: string, options: Parameters<APIRequestContext['fetch']>[1]) {
  const response = await request.fetch(path, { maxRedirects: 0, ...options });
  const text = await response.text();
  const isJson = /\bjson\b/i.test(response.headers()['content-type'] ?? '');
  return { status: response.status(), headers: response.headers(), body: !text ? null : isJson ? JSON.parse(text) : text };
}`;

const valueAtHelper = String.raw`// Reads a JSON Pointer (RFC 6901).
function valueAt(value: any, pointer: string): any {
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) || (Array.isArray(value) && !/^\d+$/.test(key)))
      return undefined;
    value = value[key];
  }
  return value;
}`;

const usableHelper = String.raw`// An empty value or one of only dots would change which address a path names.
function usable(value: any): string | number | boolean {
  expect(['string', 'number', 'boolean']).toContain(typeof value);
  expect(String(value)).toMatch(/[^.]/);
  return value;
}`;

const envHelper = String.raw`function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error('Set ' + name + ' before running this test.');
  return value;
}`;

const schemaHelper = String.raw`function matchesSchema(schema: any, value: any): boolean {
  if (value === undefined) return false;
  if (schema.anyOf) return schema.anyOf.some((option: any) => matchesSchema(option, value));
  if (schema.oneOf) return schema.oneOf.filter((option: any) => matchesSchema(option, value)).length === 1;
  if ('const' in schema) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  const within = (size: number, min = 0, max = Infinity) => size >= min && size <= max;
  switch (schema.type) {
    case undefined: return true;
    case 'null': return value === null;
    case 'string':
      return typeof value === 'string' && within(value.length, schema.minLength, schema.maxLength) &&
        (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value)) &&
        (schema.format === undefined || formats[schema.format](value));
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || (schema.type === 'integer' && !Number.isSafeInteger(value))) return false;
      const { minimum = -Infinity, maximum = Infinity, exclusiveMinimum = -Infinity, exclusiveMaximum = Infinity } = schema;
      const ratio = value / schema.multipleOf;
      const multiple = schema.multipleOf === undefined ||
        Math.abs(ratio - Math.round(ratio)) < 4 * Number.EPSILON * Math.max(Math.abs(ratio), 1);
      return value >= minimum && value <= maximum && value > exclusiveMinimum && value < exclusiveMaximum && multiple;
    }
    case 'array':
      return Array.isArray(value) && within(value.length, schema.minItems, schema.maxItems) &&
        value.every(item => matchesSchema(schema.items, item)) &&
        (!schema.uniqueItems || value.every((item, i) => !value.slice(0, i).some(other => isDeepStrictEqual(item, other))));
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const { properties = {}, required = [], additionalProperties = true } = schema;
      return required.every((key: string) => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
        Object.hasOwn(properties, key) ? matchesSchema(properties[key], item)
          : typeof additionalProperties === 'boolean' ? additionalProperties : matchesSchema(additionalProperties, item));
    }
    default: return typeof value === schema.type;
  }
}`;

function formatsUsed(schema: unknown, found = new Set<string>()) {
  if (schema === null || typeof schema !== 'object') return found;
  if ('format' in schema && typeof schema.format === 'string') found.add(schema.format);
  for (const child of Object.values(schema)) formatsUsed(child, found);
  return found;
}

// Takes each pattern from the library that the assertion engine uses, so both accept the same text.
function compileFormat(format: string) {
  if (format === 'uri') return 'value => URL.canParse(value.trim())';
  if (format === 'ipv6') return "value => /^[0-9a-f:.]+$/i.test(value) && URL.canParse('http://[' + value + ']')";
  const [check] = (z.fromJSONSchema({ type: 'string', format }) as z.ZodString).def.checks;
  return `value => ${(check._zod.def as z.core.$ZodCheckRegexDef).pattern}.test(value)`;
}

const quote = (value: unknown) => JSON.stringify(value);

function compileVariable(variable: string) {
  return variable.startsWith('env.') ? variable.replace('env.', 'credentials.') : `values.${variable}`;
}

function compileText(text: string, wrap = (code: string) => code) {
  if (!placeholdersIn(text).length) return quote(text);
  // The capture group makes every second part a variable name.
  const parts = text.split(placeholder).map((part, i) => i % 2
    ? '${' + wrap(compileVariable(part)) + '}'
    : quote(part).slice(1, -1).replaceAll('`', '\\`').replaceAll('${', '\\${'));
  return '`' + parts.join('') + '`';
}

function compileBody(value: Json): string {
  if (typeof value === 'string') return whole.test(value) ? compileVariable(whole.exec(value)[1]) : compileText(value);
  if (Array.isArray(value)) return `[${value.map(compileBody).join(', ')}]`;
  if (value === null || typeof value !== 'object') return quote(value);
  return `{ ${Object.entries(value).map(([key, item]) => `${quote(key)}: ${compileBody(item)}`).join(', ')} }`;
}

function compileAssertion(assertion: ScenarioAssertion) {
  const actual = `valueAt(response, ${quote(assertion.path)})`;
  const expectation = `expect(${actual}, ${quote(assertion.path)})`;
  switch (assertion.check) {
    case 'equals': return `${expectation}.toStrictEqual(${quote(assertion.value)});`;
    case 'schema': return `expect(matchesSchema(${quote(assertion.schema)}, ${actual}), ${quote(assertion.path + ' matches its schema')}).toBe(true);`;
    case 'threshold': {
      const matcher = { '<': 'toBeLessThan', '<=': 'toBeLessThanOrEqual', '>': 'toBeGreaterThan', '>=': 'toBeGreaterThanOrEqual' }[assertion.op];
      return `${expectation}.${matcher}(${assertion.value});`;
    }
    case 'matches': return `${expectation}.toMatch(new RegExp(${quote(assertion.pattern)}, ${quote(assertion.flags ?? '')}));`;
    case 'oneOf': return `expect(${quote(assertion.values)}, ${quote(assertion.path)}).toContainEqual(${actual});`;
  }
}

function compileStep({ name, method, path, headers, body, status, idempotent, assertions = [], extract = {} }: ApiStep) {
  const options = [
    `method: ${quote(method)}`,
    ...(headers ? [`headers: { ${Object.entries(headers).map(([key, value]) => `${quote(key)}: ${compileText(value)}`).join(', ')} }`] : []),
    ...(body ? [`data: ${compileBody(body)}`] : []),
  ];
  const lines = [
    `const exchange = () => send(request, ${compileText(path, code => `encodeURIComponent(${code})`)}, {`,
    ...options.map(option => `  ${option},`),
    '});',
    'const response = await exchange();',
    ...(idempotent ? ['const repeated = await exchange();'] : []),
    `expect(response.status).toBe(${status});`,
    ...(idempotent ? [
      'expect(repeated.status).toBe(response.status);',
      'expect(repeated.body).toStrictEqual(response.body);',
    ] : []),
    ...assertions.map(compileAssertion),
    ...Object.entries(extract).map(([variable, pointer]) => `values.${variable} = usable(valueAt(response, ${quote(pointer)}));`),
  ];
  return [`  await test.step(${quote(name)}, async () => {`, ...lines.map(line => `    ${line}`), '  });'];
}

/** Writes an approved chain as a Playwright test that needs only @playwright/test. Credentials stay in the environment. */
export function compileApiSpec(scenarioInput: unknown, specInput: unknown, target: ApiTarget): string {
  const { title, steps } = checkApproved(scenarioInput, specInput, target);
  const assertions = steps.flatMap(step => step.assertions ?? []);
  const schemas = assertions.flatMap(assertion => assertion.check === 'schema' ? [assertion.schema] : []);
  const extracts = steps.some(step => Object.keys(step.extract ?? {}).length);
  const credentials = credentialNames(steps);
  const formats = [...formatsUsed(schemas)].map(format => `  ${quote(format)}: ${compileFormat(format)},`);
  return [
    ...(schemas.length ? ["import { isDeepStrictEqual } from 'node:util';"] : []),
    "import { test, expect, type APIRequestContext } from '@playwright/test';",
    '',
    `test.use({ baseURL: ${quote(target.origin)} });`,
    '',
    sendHelper, '',
    ...(assertions.length || extracts ? [valueAtHelper, ''] : []),
    ...(extracts ? [usableHelper, ''] : []),
    ...(credentials.length ? [envHelper, ''] : []),
    ...(schemas.length ? [
      'const formats: Record<string, (value: string) => boolean> = {', ...formats, '};', '',
      schemaHelper, '',
    ] : []),
    `test(${quote(title)}, async ({ request }) => {`,
    // Read every credential first, so a missing one cannot stop the test after it has written something.
    ...(credentials.length ? [`  const credentials = { ${credentials.map(key => `${key}: env(${quote(key)})`).join(', ')} };`, ''] : []),
    ...(extracts ? ['  const values: Record<string, string | number | boolean> = {};', ''] : []),
    ...steps.flatMap(compileStep),
    '});',
    '',
  ].join('\n');
}

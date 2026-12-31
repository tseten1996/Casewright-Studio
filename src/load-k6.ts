import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type ApiScenarioSpec, type ApiTarget, compileApiSpec, validateApiSpec } from './api-runner.js';
import { checkLocalUrl } from './local-runner.js';
import { type K6Summary, k6SummarySchema } from './metrics-store.js';
import { validateScenario } from './scenario.js';

// Each stage ends at a percentage of the duration with a percentage of the virtual users.
const shapes = {
  smoke: { maxVus: 5, maxSeconds: 60, start: 100, stages: [[100, 100]] },
  baseline: { maxVus: 20, maxSeconds: 600, start: 0, stages: [[10, 100], [90, 100], [100, 0]] },
  stress: { maxVus: 100, maxSeconds: 600, start: 0, stages: [[20, 25], [40, 50], [60, 75], [90, 100], [100, 0]] },
  spike: { maxVus: 100, maxSeconds: 300, start: 10, stages: [[40, 10], [45, 100], [60, 100], [65, 10], [100, 10]] },
  soak: { maxVus: 20, maxSeconds: 3600, start: 0, stages: [[5, 100], [95, 100], [100, 0]] },
};

const limitMs = z.int().min(1).max(60_000);
const profileSchema = z.strictObject({
  format: z.literal('casewright-load-profile/v1'),
  kind: z.enum(['smoke', 'baseline', 'stress', 'spike', 'soak']),
  vus: z.int().min(1),
  durationSeconds: z.int().min(10),
  maxRequests: z.int().min(1).max(100_000),
  thresholds: z.strictObject({ p50Ms: limitMs, p95Ms: limitMs, p99Ms: limitMs, errorRate: z.number().min(0).max(1) }),
});
export type LoadProfile = z.infer<typeof profileSchema>;

function parse<T>(schema: z.ZodType<T>, input: unknown, subject: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  // Zod can quote unknown keys, so name only the known path.
  const field = [subject, result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
  throw new Error(`${field} is missing, unsupported or has an unknown field.`);
}

function validateLoadProfile(input: unknown): LoadProfile {
  const profile = parse(profileSchema, input, 'Load profile');
  const { maxVus, maxSeconds } = shapes[profile.kind];
  if (profile.vus > maxVus) throw new Error(`Load profile vus must be ${maxVus} or fewer for ${profile.kind}.`);
  if (profile.durationSeconds > maxSeconds)
    throw new Error(`Load profile durationSeconds must be ${maxSeconds} or fewer for ${profile.kind}.`);
  return profile;
}

export function loadProfileDigest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(validateLoadProfile(input))).digest('hex');
}

export type LoadTarget = ApiTarget & {
  // The profile sets how hard the application is hit, so it needs its own stored human approval.
  approved: { profile: string | undefined };
};

// Drops floating point noise such as 1 - 0.07.
const round = (value: number) => Number(value.toPrecision(12));

function loadOptions({ kind, vus, durationSeconds, thresholds }: LoadProfile) {
  const { start, stages } = shapes[kind];
  const users = (percent: number) => Math.ceil(vus * percent / 100);
  const endOf = (percent: number) => Math.round(durationSeconds * percent / 100);
  return {
    scenarios: { [kind]: {
      executor: 'ramping-vus',
      startVUs: users(start),
      stages: stages.map(([end, percent], i) => ({
        duration: `${endOf(end) - endOf(stages[i - 1]?.[0] ?? 0)}s`, target: users(percent),
      })),
      // k6 would otherwise run up to 30 seconds past the approved duration.
      gracefulStop: '0s',
      gracefulRampDown: '0s',
    } },
    thresholds: {
      http_req_duration: [`p(50)<=${thresholds.p50Ms}`, `p(95)<=${thresholds.p95Ms}`, `p(99)<=${thresholds.p99Ms}`],
      http_req_failed: [`rate<=${thresholds.errorRate}`],
      checks: [`rate>=${round(1 - thresholds.errorRate)}`],
    },
    summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  };
}

function scriptStep({ name, method, path, headers = {}, body, status, extract }: ApiScenarioSpec['steps'][number]) {
  const typed = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
  return {
    name, method, path, headers: body && !typed ? { 'Content-Type': 'application/json', ...headers } : headers, body, status, extract,
  };
}

// The same for every script. It repeats what the API runner does, because k6 cannot import Casewright.
const runtime = String.raw`function env(name) {
  if (!__ENV[name]) throw new Error('Set ' + name + ' before running this script.');
  return __ENV[name];
}

function fill(text, values, encode = String) {
  return text.replace(/\{\{([\w.]+)\}\}/g, (_, name) => encode(values[name]));
}

function fillBody(value, values) {
  if (typeof value === 'string') {
    const whole = /^\{\{([\w.]+)\}\}$/.exec(value);
    return whole ? values[whole[1]] : fill(value, values);
  }
  if (Array.isArray(value)) return value.map(item => fillBody(item, values));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillBody(item, values)]));
}

function parseBody(response, headers) {
  if (!response.body || !/\bjson\b/i.test(headers['content-type'] || '')) return response.body;
  try {
    return JSON.parse(response.body);
  } catch {
    return undefined;
  }
}

// Reads a JSON Pointer (RFC 6901).
function valueAt(value, pointer) {
  for (const part of pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) || (Array.isArray(value) && !/^\d+$/.test(key)))
      return undefined;
    value = value[key];
  }
  return value;
}

// An empty value or one of only dots would change which address a path names.
function usable(value) {
  return ['string', 'number', 'boolean'].includes(typeof value) && /[^.]/.test(String(value));
}

function extractValues(step, response, values) {
  if (!step.extract) return true;
  const headers = Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key.toLowerCase(), value]));
  const received = { status: response.status, headers, body: parseBody(response, headers) };
  return Object.entries(step.extract).every(([name, pointer]) => {
    values[name] = valueAt(received, pointer);
    return usable(values[name]);
  });
}

function runStep(step, index, values) {
  const url = origin + fill(step.path, values, encodeURIComponent);
  const body = step.body ? JSON.stringify(fillBody(step.body, values)) : null;
  const response = http.request(step.method, url, body, {
    headers: Object.fromEntries(Object.entries(step.headers).map(([key, value]) => [key, fill(value, values)])),
    redirects: 0,
    timeout: '10s',
    responseType: step.extract ? 'text' : 'none',
    responseCallback: http.expectedStatuses(step.status),
    tags: { name: step.name },
  });
  // k6 refuses some step names as check names, such as one with '::'.
  return check(response, { ['Step ' + (index + 1)]: () => response.status === step.status && extractValues(step, response, values) });
}

export default function () {
  if (exec.scenario.iterationInTest >= maxIterations) exec.test.abort('The request budget is used up.');
  const values = { ...credentials };
  steps.every((step, index) => runStep(step, index, values));
  sleep(1);
}

export function handleSummary(data) {
  return { 'k6-summary.json': JSON.stringify(data, null, 2), stdout: 'Wrote k6-summary.json\n' };
}
`;

/** Writes an approved API chain as a k6 script for the local application. Credentials stay in the environment. */
export function generateK6Script(scenarioInput: unknown, specInput: unknown, profileInput: unknown, target: LoadTarget): string {
  const { origin, approved } = target;
  // Use one validated copy throughout, so accessors cannot return different values after the approval check.
  const scenario = validateScenario(scenarioInput);
  const spec = validateApiSpec(specInput);
  // Exporting the functional test checks both approvals, the target and the first step.
  compileApiSpec(scenario, spec, target);
  if (!approved.profile) throw new Error('Review and approve this load profile before exporting it.');
  const profile = validateLoadProfile(profileInput);
  if (loadProfileDigest(profile) !== approved.profile)
    throw new Error('The load profile changed after approval. Review and approve this version.');
  for (const { path } of spec.steps) checkLocalUrl(origin + path, origin);

  const maxIterations = Math.floor(profile.maxRequests / spec.steps.length);
  if (!maxIterations) throw new Error('Load profile maxRequests must allow at least one run of every step.');
  const steps = JSON.stringify(spec.steps.map(scriptStep), null, 2);
  // The script fills only these fields. A name or pointer can hold the same text without needing a credential.
  const filled = JSON.stringify(spec.steps.map(({ path, headers, body }) => [path, headers, body]));
  const credentials = [...new Set([...filled.matchAll(/\{\{(env\.\w+)\}\}/g)].map(match => match[1]))];
  return [
    '// Generated by Casewright Studio from an approved API scenario. Review it again after any edit.',
    '// Each step checks its status and the values it extracts. Other assertions and repeated requests are left out.',
    `// Scenario: ${JSON.stringify(scenario.payload.title)}`,
    "import { check, sleep } from 'k6';",
    "import exec from 'k6/execution';",
    "import http from 'k6/http';",
    '',
    `const origin = ${JSON.stringify(origin)};`,
    `// At most ${profile.maxRequests} requests, with ${spec.steps.length} in each iteration.`,
    `const maxIterations = ${maxIterations};`,
    '',
    `export const options = ${JSON.stringify(loadOptions(profile), null, 2)};`,
    '',
    `const steps = ${steps};`,
    '',
    `const credentials = {${credentials.map(name => ` ${JSON.stringify(name)}: env(${JSON.stringify(name.slice('env.'.length))})`).join(',')} };`,
    '',
    runtime,
  ].join('\n');
}

const exportSchema = z.object({ metrics: z.object({
  http_req_duration: z.object({ values: z.object({ med: z.number(), 'p(95)': z.number(), 'p(99)': z.number() }) }),
  http_req_failed: z.object({ values: z.object({ rate: z.number() }) }),
  http_reqs: z.object({ values: z.object({ count: z.number() }) }),
}) });

/** Reads the data that a generated script writes to k6-summary.json, and drops everything but these numbers. */
export function importK6Summary(input: unknown): K6Summary {
  const { http_req_duration: latency, http_req_failed: failed, http_reqs: sent } = parse(exportSchema, input, 'k6 summary').metrics;
  return parse(k6SummarySchema, {
    p50Ms: latency.values.med, p95Ms: latency.values['p(95)'], p99Ms: latency.values['p(99)'],
    errorRate: failed.values.rate, requests: sent.values.count,
  }, 'k6 summary');
}

const toleranceSchema = z.strictObject({
  // The share by which each percentile may rise, where 0.1 is ten percent.
  latency: z.number().nonnegative(),
  // The amount by which the error rate may rise, because a share of a zero rate would allow nothing.
  errorRate: z.number().min(0).max(1),
});

export function compareK6Summary(baselineInput: K6Summary, currentInput: K6Summary, toleranceInput: z.infer<typeof toleranceSchema>) {
  const baseline = parse(k6SummarySchema, baselineInput, 'Baseline k6 summary');
  const current = parse(k6SummarySchema, currentInput, 'Current k6 summary');
  const tolerance = parse(toleranceSchema, toleranceInput, 'k6 tolerance');
  const metrics = (['p50Ms', 'p95Ms', 'p99Ms', 'errorRate'] as const).map(metric => {
    const limit = round(metric === 'errorRate' ? baseline[metric] + tolerance.errorRate : baseline[metric] * (1 + tolerance.latency));
    return { metric, baseline: baseline[metric], current: current[metric], limit, regressed: round(current[metric]) > limit };
  });
  return { passed: metrics.every(({ regressed }) => !regressed), metrics };
}

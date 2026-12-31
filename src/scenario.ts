import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkSecrets } from './blueprint.js';
import { type Plan, validatePlan, validateUrl } from './plan.js';
import { sensitiveSegment } from './sensitive.js';

// Hidden and reordering characters could make approved text differ from what a person read.
export const text = z.string().max(4000)
  .refine(value => value.trim() !== '' && !/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
const title = text.max(160);
const count = (max: number) => z.int().min(1).max(max);

const envelope = {
  format: z.literal('casewright-scenario/v1'),
  blueprint: z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
};

const schema = z.discriminatedUnion('kind', [
  // validatePlan checks this payload after the envelope parses.
  z.strictObject({ ...envelope, kind: z.literal('browser'), payload: z.custom<Plan>() }),
  z.strictObject({ ...envelope, kind: z.literal('api'), payload: z.strictObject({
    title, url: text, method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
    status: z.int().min(100).max(599),
  }) }),
  z.strictObject({ ...envelope, kind: z.literal('db'), payload: z.strictObject({
    title, query: text, rows: z.int().min(0),
  }) }),
  z.strictObject({ ...envelope, kind: z.literal('agent'), payload: z.strictObject({
    title, prompt: text, expected: text,
  }) }),
  z.strictObject({ ...envelope, kind: z.literal('eval'), payload: z.strictObject({
    title, prompt: text, rubric: text, minScore: z.number().min(0).max(1),
  }) }),
  z.strictObject({ ...envelope, kind: z.literal('load'), payload: z.strictObject({
    title, url: text, users: count(1000), seconds: count(3600), maxMs: count(60_000),
  }) }),
  z.strictObject({ ...envelope, kind: z.literal('resilience'), payload: z.strictObject({
    title, url: text, fault: z.enum(['latency', 'error', 'disconnect']), expected: text,
  }) }),
  // The persona describes the caller. The last reply must speak the expected text.
  z.strictObject({ ...envelope, kind: z.literal('voice'), payload: z.strictObject({
    title, url: text, persona: text, expected: text,
  }) }),
]);

export type Scenario = z.infer<typeof schema>;
export type ScenarioKind = Scenario['kind'];

function checkUrl(input: string) {
  const url = validateUrl(input);
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    throw new Error('Scenario payload.url contains invalid percent encoding.');
  }
  checkSecrets(decoded, ['payload', 'url']);
  const path = decoded.replace(/^https?:\/\/[^/]+/i, '');
  if (path.split('/').some(sensitiveSegment))
    throw new Error('Scenario payload.url contains a possible credential. Use a test URL without secrets.');
}

// The caller holds the approval. An envelope is untrusted, so it cannot state that it is approved.
export function validateScenario(input: unknown, approvedDigest?: string): Scenario {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    // Cyclic, too deep or not representable as JSON.
  }
  if (json === undefined) throw new Error('Scenario must be JSON data.');
  // Validate a plain copy so accessors cannot return different values later.
  const result = schema.safeParse(JSON.parse(json));
  if (!result.success) {
    // Zod can quote unknown keys, so name only the known path.
    const field = ['Scenario', result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
    throw new Error(`${field} is missing, unsupported or has an unknown field.`);
  }
  const scenario = result.data;
  if (scenario.kind === 'browser') scenario.payload = validatePlan(scenario.payload);
  checkSecrets(scenario);
  if ('url' in scenario.payload) checkUrl(scenario.payload.url);
  if (approvedDigest !== undefined && approvedDigest !== digest(scenario))
    throw new Error('Scenario does not match its approval. Review and approve this version.');
  return scenario;
}

// Validation rebuilds each object in schema order, so key order cannot change the digest.
function digest(scenario: Scenario) {
  return createHash('sha256').update(JSON.stringify(scenario)).digest('hex');
}

export function scenarioDigest(input: unknown): string {
  return digest(validateScenario(input));
}

export function fromPlan(plan: unknown): Scenario {
  return validateScenario({ format: 'casewright-scenario/v1', kind: 'browser', payload: plan });
}

export function toPlan(input: unknown): Plan {
  const scenario = validateScenario(input);
  if (scenario.kind !== 'browser') throw new Error('Only a browser scenario contains a plan.');
  return scenario.payload;
}

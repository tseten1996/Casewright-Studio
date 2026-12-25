import { z } from 'zod';
import { checkSecret, sensitiveWorkflowValue } from './sensitive.js';

const maxBytes = 256 * 1024;

// Ids later become file names, so they must be portable.
const id = z.string()
  .regex(/^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'must use 1–64 lowercase letters, digits and single hyphens between them')
  .refine(value => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value), 'is a reserved name on Windows');

// Format characters can hide or reorder text that a person approves and an agent follows.
function text(max: number, unsupported = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u) {
  return z.string().max(max)
    .refine(value => value.trim() !== '', 'must not be blank')
    .refine(value => value.isWellFormed(), 'contains malformed Unicode')
    .refine(value => !unsupported.test(value), 'contains unsupported control characters');
}

const schema = z.strictObject({
  format: z.literal('casewright-blueprint/v1'),
  title: text(160),
  target: text(1000),
  components: z.array(z.strictObject({
    id, name: text(160), summary: text(500),
    kind: z.enum(['interface', 'service', 'data', 'workflow', 'integration']),
  })).min(1).max(100),
  agents: z.array(z.strictObject({
    id, role: text(500),
    components: z.array(id).max(100),
    tools: z.array(id).max(100),
    skills: z.array(id).max(50),
    guardrails: z.array(id).max(50),
  })).max(50),
  servers: z.array(z.strictObject({
    id, kind: z.enum(['scaffold', 'existing']),
    tools: z.array(z.strictObject({
      id, summary: text(500), effect: z.enum(['read', 'write']),
      inputs: z.array(z.strictObject({ id, type: z.enum(['string', 'number', 'boolean']) })).max(20),
    })).min(1).max(50),
  })).max(20),
  skills: z.array(z.strictObject({
    // 1,024 is the Agent Skills specification's limit.
    id, description: text(1024), instructions: text(20_000, /[^\P{Cc}\n\t]|[\p{Cf}\p{Zl}\p{Zp}]/u),
  })).max(50),
  guardrails: z.array(z.strictObject({
    id, kind: z.enum(['human-approval', 'input-validation', 'data-handling', 'scope']), rule: text(1000),
  })).max(50),
  seams: z.array(z.strictObject({
    id, covers: id, kind: z.enum(['contract', 'behavior']),
    given: text(1000), when: text(1000), then: text(1000),
  })).max(500),
});

export type Blueprint = z.infer<typeof schema>;

function fieldName(path: PropertyKey[]) {
  return path.map(key => typeof key === 'number' ? `[${key}]` : '.' + String(key)).join('').slice(1) || 'Blueprint';
}

// Zod names unknown keys in its messages, so describe each issue without its text.
function problem(issue: z.core.$ZodIssue) {
  switch (issue.code) {
    case 'unrecognized_keys': return 'has an unknown field';
    case 'invalid_type': return 'is missing or has the wrong type';
    case 'invalid_value': return 'is not an allowed value';
    case 'too_small': return 'must not be empty';
    case 'too_big': return `exceeds its limit of ${issue.maximum}`;
    default: return issue.message;
  }
}

function checkSecrets(value: unknown, path: PropertyKey[] = []) {
  if (typeof value === 'string') {
    const field = fieldName(path);
    checkSecret(field, value);
    if (sensitiveWorkflowValue(value))
      throw new Error(`${field} contains a possible secret or personal data. Use a synthetic value.`);
  } else if (Array.isArray(value)) value.forEach((item, i) => checkSecrets(item, [...path, i]));
  else for (const [key, item] of Object.entries(value)) checkSecrets(item, [...path, key]);
}

function checkUnique(field: string, ids: string[], suffix = '', seen = new Set<string>()) {
  ids.forEach((value, i) => {
    if (seen.has(value)) throw new Error(`${field}[${i}]${suffix} repeats an earlier id.`);
    seen.add(value);
  });
}

const idsOf = (items: { id: string }[]) => items.map(item => item.id);

function checkReferences({ components, agents, servers, skills, guardrails, seams }: Blueprint) {
  // One namespace lets a seam name what it covers by id alone.
  const seen = new Set<string>();
  const sections = { components, agents, servers, skills, guardrails, seams };
  for (const [field, items] of Object.entries(sections)) checkUnique(field, idsOf(items), '.id', seen);
  servers.forEach(({ tools }, i) => {
    checkUnique(`servers[${i}].tools`, idsOf(tools), '.id', seen);
    tools.forEach(({ inputs }, j) => checkUnique(`servers[${i}].tools[${j}].inputs`, idsOf(inputs), '.id'));
  });

  const known = {
    components: new Set(idsOf(components)),
    tools: new Set(servers.flatMap(({ tools }) => idsOf(tools))),
    skills: new Set(idsOf(skills)),
    guardrails: new Set(idsOf(guardrails)),
  };
  agents.forEach((agent, i) => {
    for (const kind of ['components', 'tools', 'skills', 'guardrails'] as const) {
      const field = `agents[${i}].${kind}`;
      checkUnique(field, agent[kind]);
      const missing = agent[kind].findIndex(value => !known[kind].has(value));
      if (missing >= 0) throw new Error(`${field}[${missing}] does not match an id in this blueprint's ${kind}.`);
    }
  });
  const coverable = new Set([...idsOf(agents), ...Object.values(known).flatMap(ids => [...ids])]);
  const missing = seams.findIndex(({ covers }) => !coverable.has(covers));
  if (missing >= 0)
    throw new Error(`seams[${missing}].covers does not match a component, agent, tool, skill or guardrail.`);
}

export function validateBlueprint(input: unknown): Blueprint {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    // Cyclic, too deep or not representable as JSON.
  }
  if (json === undefined || Buffer.byteLength(json) > maxBytes)
    throw new Error('Blueprint must be JSON data of at most 256 KiB.');
  // Validate a plain copy so accessors cannot return different values later.
  const result = schema.safeParse(JSON.parse(json));
  if (!result.success) {
    const [issue] = result.error.issues;
    throw new Error(`${fieldName(issue.path)} ${problem(issue)}.`);
  }
  checkSecrets(result.data);
  checkReferences(result.data);
  return result.data;
}

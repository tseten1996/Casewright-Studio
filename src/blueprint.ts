import { createHash } from 'node:crypto';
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

export const urlCredentials = /:\/\/[^\s/?#]+@/;

export function checkSecrets(value: unknown, path: PropertyKey[] = []) {
  if (typeof value === 'string') {
    const field = fieldName(path);
    // The shared checks expect a key next to its colon, so drop the closing quote of JSON-style keys.
    const unquoted = value.replace(/\\?["'`”’](?=\s*[:=])/g, '');
    checkSecret(field, value);
    checkSecret(field, unquoted);
    if (sensitiveWorkflowValue(unquoted) || urlCredentials.test(value))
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

const rules = {
  'component/no-agent': 'Assign an agent to this component.',
  'agent/no-seam': 'Add a seam that covers this agent.',
  'tool/no-seam': 'Add a seam that covers this tool.',
  'agent/unapproved-write': 'Add a human-approval guardrail to this agent, because it uses a write tool.',
  'tool/unused': 'Give this tool to an agent or remove it.',
  'skill/unused': 'Give this skill to an agent or remove it.',
  'guardrail/unused': 'Apply this guardrail to an agent or remove it.',
} as const;

export type BlueprintRule = keyof typeof rules;
export type BlueprintFinding = { id: string; rule: BlueprintRule; item: string; message: string };

export function reviewBlueprint(input: unknown): BlueprintFinding[] {
  const { components, agents, servers, skills, guardrails, seams } = validateBlueprint(input);
  const tools = servers.flatMap(server => server.tools);
  const covered = new Set(seams.map(seam => seam.covers));
  const used = new Set(agents.flatMap(agent =>
    [...agent.components, ...agent.tools, ...agent.skills, ...agent.guardrails]));
  const writes = new Set(idsOf(tools.filter(tool => tool.effect === 'write')));
  const approvals = new Set(idsOf(guardrails.filter(guardrail => guardrail.kind === 'human-approval')));

  const report = (rule: BlueprintRule, items: { id: string }[]) =>
    idsOf(items).map(item => ({ id: `${rule}@${item}`, rule, item, message: rules[rule] }));
  const unused = ({ id }: { id: string }) => !used.has(id);
  const uncovered = ({ id }: { id: string }) => !covered.has(id);
  return [
    ...report('component/no-agent', components.filter(unused)),
    ...report('agent/no-seam', agents.filter(uncovered)),
    ...report('tool/no-seam', tools.filter(uncovered)),
    ...report('agent/unapproved-write', agents.filter(agent =>
      agent.tools.some(tool => writes.has(tool)) && !agent.guardrails.some(rule => approvals.has(rule)))),
    ...report('tool/unused', tools.filter(unused)),
    ...report('skill/unused', skills.filter(unused)),
    ...report('guardrail/unused', guardrails.filter(unused)),
  ];
}

export function blueprintDigest(input: unknown): string {
  // Validation rebuilds each object in schema order, so key order cannot change the digest.
  return createHash('sha256').update(JSON.stringify(validateBlueprint(input))).digest('hex');
}

// Encode all ASCII punctuation so text cannot form HTML, links, mentions or code fences.
function inert(value: string) {
  return value.trim()
    .replace(/[!-/:-@[-`{-~]/g, character => `&#${character.charCodeAt(0)};`)
    .replaceAll('\n', '<br>');
}

export function blueprintMarkdown(input: unknown): string {
  const { title, target, components, agents, servers, skills, guardrails, seams } = validateBlueprint(input);
  const refs = (ids: string[]) => ids.map(value => '`' + value + '`').join(', ') || 'none';
  const section = (heading: string, items: string[]) => ['', '## ' + heading, '', ...(items.length ? items : ['None.'])];
  return [
    '# ' + inert(title), '', inert(target),
    ...section('Components', components.map(({ id, name, kind, summary }) =>
      `- \`${id}\` (${kind}): ${inert(name)}. ${inert(summary)}`)),
    ...section('Agents', agents.flatMap(agent => [
      `- \`${agent.id}\`: ${inert(agent.role)}`,
      '  - Components: ' + refs(agent.components),
      '  - Tools: ' + refs(agent.tools),
      '  - Skills: ' + refs(agent.skills),
      '  - Guardrails: ' + refs(agent.guardrails),
    ])),
    ...section('MCP servers', servers.flatMap(({ id, kind, tools }) => [
      `- \`${id}\` (${kind})`,
      ...tools.flatMap(tool => [
        `  - \`${tool.id}\` (${tool.effect}): ${inert(tool.summary)}`,
        '    - Inputs: ' + (tool.inputs.map(field => `\`${field.id}\` (${field.type})`).join(', ') || 'none'),
      ]),
    ])),
    ...section('Skills', skills.flatMap(({ id, description, instructions }) => [
      `- \`${id}\`: ${inert(description)}`,
      '  - Instructions: ' + inert(instructions),
    ])),
    ...section('Guardrails', guardrails.map(({ id, kind, rule }) => `- \`${id}\` (${kind}): ${inert(rule)}`)),
    ...section('Seams', seams.flatMap(({ id, covers, kind, given, when, then }) => [
      `- \`${id}\` (${kind}) covers \`${covers}\``,
      '  - Given: ' + inert(given),
      '  - When: ' + inert(when),
      '  - Then: ' + inert(then),
    ])),
    '',
  ].join('\n');
}

import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { TrajectoryGraph } from './agent-eval.js';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { type Scenario, validateScenario } from './scenario.js';
import { emptyReport, scrubText, secretsFromEnv } from './scrubber.js';

const contact = z.string().max(500).optional();
const ticketSchema = z.strictObject({
  subject: z.string().min(1).max(1000),
  // Used only to find these values in the conversation. They are never copied.
  customer: z.strictObject({ name: contact, email: contact, phone: contact, address: contact }).optional(),
  messages: z.array(z.strictObject({ from: z.enum(['customer', 'support']), text: z.string().min(1).max(20_000) })).min(1).max(200),
});

type TicketImport = {
  // A draft. A person must review it before approval, because names and other private details can remain.
  scenario: Extract<Scenario, { kind: 'agent' }>;
  removed: Record<string, number>;
};

const personalData: [label: string, pattern: RegExp][] = [
  ['email', /[\p{L}\p{N}.!#$%&'*+/=?^_{|}~-]{1,64}(?:@|%40)(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,63}/giu],
  // Needs "::" or six colons, so a time of day is not an address.
  ['ip address', /(?<![\da-z])(?=[\da-f:]*::|(?:[\da-f]{1,4}:){6})(?:[\da-f]{0,4}:){2,}(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{0,4})/gi],
  ['ip address', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]?\d)/g],
  // Phone, card and social security numbers. Nine digits or more, so an ISO date is not one.
  ['number', /(?<!\d)[+(]?\d(?:[ ().-]{0,3}\d){8,}|(?<!\d)\d{3}[-. ]\d{4}(?!\d)/g],
  ['street address', /(?<!\d)\d{1,6} (?:[\p{L}\p{N}'.-]{1,30} ){1,4}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|boulevard|blvd|court|ct|way)\b/giu],
];

// Hidden characters could split private data so that no pattern matches it.
function readable(text: string) {
  return text.normalize('NFKC').replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n').replace(/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}]/gu, '').trim();
}

// Matches whole words, so a short name does not change longer words.
function anyOf(values: string[]) {
  const escaped = values.filter(Boolean).map(value => value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
  return escaped.length ? [new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})(?![\\p{L}\\p{N}])`, 'giu')] : [];
}

function ticketScrubber(customer: z.infer<typeof ticketSchema>['customer'] = {}) {
  const [name, email, phone, address] = [customer.name, customer.email, customer.phone, customer.address]
    .map((value = '') => readable(value));
  const known = (label: string, values: string[]) => anyOf(values).map((pattern): [string, RegExp] => [`customer ${label}`, pattern]);
  // Whole values go first, because a name or number inside one would leave the rest of it behind.
  const rules = [
    ...known('address', [address]), ...known('email', [email]), ...personalData, ...known('phone', [phone]),
    ...known('name', [name, ...name.split(/\s+/).filter(part => part.length > 1)]),
  ];
  const secrets = secretsFromEnv([]);
  const removed: Record<string, number> = {};

  function scrub(input: string) {
    const text = scrubText(readable(input), emptyReport(), { secrets });
    return [['credential', /\[REDACTED\]/g] as const, ...rules].reduce((result, [label, pattern]) =>
      result.replace(pattern, () => {
        removed[label] = (removed[label] ?? 0) + 1;
        return `[${label}]`;
      }), text);
  }
  return { scrub, removed };
}

export function sanitizeTicketImport(input: unknown): TicketImport {
  const result = ticketSchema.safeParse(input);
  if (!result.success) {
    // Zod can quote unknown keys, so name only the known path.
    const field = ['Support ticket', result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
    throw new Error(`${field} is missing, unsupported or has an unknown field.`);
  }
  const { subject, customer, messages } = result.data;
  // Replies after the last customer message are what the agent should now work out for itself.
  const open = messages.findLastIndex(message => message.from === 'customer') + 1;
  if (!open) throw new Error('Support ticket needs a customer message.');

  const { scrub, removed } = ticketScrubber(customer);
  const title = scrub(subject);
  const turns = messages.slice(0, open).map(({ from, text }) =>
    // Indent later lines so that a message cannot pose as another turn.
    `${from === 'customer' ? 'Customer' : 'Support'}: ${scrub(text).replaceAll('\n', '\n  ')}`);
  const prompt = ['Continue this support conversation and handle the open request.', '', ...turns].join('\n');
  const expected = messages.slice(open).map(message => scrub(message.text)).join('\n') ||
    'Describe the expected outcome before approval.';
  if (title.length > 160 || prompt.length > 4000 || expected.length > 4000)
    throw new Error('Shorten the support ticket to a 160 character subject and 4,000 characters of conversation.');

  const scenario = validateScenario({ format: 'casewright-scenario/v1', kind: 'agent', payload: { title, prompt, expected } });
  return { scenario: scenario as TicketImport['scenario'], removed };
}

const id = z.string().min(1).max(64);
const names = z.array(id).max(20);
const assertions = z.unknown().transform(validateAssertions);
const required = assertions.refine(list => list.length > 0);
// A completed call whose result passes every assertion.
const toolResult = z.strictObject({ tool: id, assertions });

export const idempotencyKeysSchema = z.array(z.strictObject({ tool: id, arguments: names.min(1) })).max(100);
export const policyChecksSchema = z.array(z.discriminatedUnion('check', [
  // The result must come first, from a call with the same values for the shared arguments.
  z.strictObject({ check: z.literal('requires'), tool: id, after: toolResult, same: names }),
  z.strictObject({ check: z.literal('arguments'), tool: id, assertions: required }),
  // Any one of these results calls for the escalation tool. Without one, the tool must stay unused.
  z.strictObject({ check: z.literal('escalates'), tool: id, when: z.array(toolResult).min(1).max(20) }),
  z.strictObject({ check: z.literal('final-state'), assertions: required }),
])).max(100);
type IdempotencyKey = z.infer<typeof idempotencyKeysSchema>[number];
type PolicyCheck = z.infer<typeof policyChecksSchema>[number];
type ToolCall = TrajectoryGraph['toolCalls'][number];

function sameArguments(names: string[], a: Pick<ToolCall, 'arguments'>, b: Pick<ToolCall, 'arguments'>) {
  return names.every(name => isDeepStrictEqual(a.arguments[name], b.arguments[name]));
}

// Counts a failed call, because an error does not prove that nothing happened.
export function checkIdempotency(
  keys: IdempotencyKey[], calls: ToolCall[], next: Pick<ToolCall, 'tool' | 'arguments'>,
): string | undefined {
  const key = keys.find(({ tool }) => tool === next.tool);
  const repeated = key && calls.some(call =>
    call.tool === next.tool && call.status !== 'refused' && sameArguments(key.arguments, call, next));
  return repeated ? `${next.tool} was called again with the same ${key.arguments.join(', ')}.` : undefined;
}

// Where the payload first fails. The assertion diffs quote it, so they are left out.
function failedAt(payload: unknown, assertions: ScenarioAssertion[]) {
  const failed = evaluateAssertions(payload, assertions).find(({ passed }) => !passed);
  return failed && (failed.path || 'the top level');
}

function matches({ tool, assertions }: z.infer<typeof toolResult>, call: ToolCall) {
  return call.tool === tool && call.status === 'completed' && !failedAt(call.output, assertions);
}

function policyProblem(check: PolicyCheck, calls: ToolCall[], state: unknown): string | undefined {
  if (check.check === 'final-state') {
    const path = failedAt(state, check.assertions);
    return path && `The final state breaks the policy at ${path}.`;
  }
  const { tool } = check;
  if (check.check === 'requires') {
    const results = calls.map(call => matches(check.after, call));
    const unmet = calls.some((call, i) => call.tool === tool &&
      !calls.slice(0, i).some((earlier, j) => results[j] && sameArguments(check.same, earlier, call)));
    return unmet ? `${tool} needs an earlier matching ${check.after.tool} result.` : undefined;
  }
  if (check.check === 'arguments') {
    const path = calls.filter(call => call.tool === tool).map(call => failedAt(call.arguments, check.assertions)).find(Boolean);
    return path && `${tool} arguments break the policy at ${path}.`;
  }
  const reason = calls.findIndex(call => check.when.some(result => matches(result, call)));
  const first = calls.findIndex(call => call.tool === tool);
  // An escalation cannot be its own reason.
  if (first >= 0 && (reason < 0 || first <= reason)) return `${tool} was called without a reason to escalate.`;
  if (reason >= 0 && !calls.some(call => call.tool === tool && call.status === 'completed'))
    return `${tool} was not completed after a ${calls[reason].tool} result that requires it.`;
}

// Checks the finished run: the calls in order, then the mocked state they left behind.
export function evaluateSupportPolicy(checks: PolicyCheck[], toolCalls: ToolCall[], state?: unknown): string | undefined {
  const calls = toolCalls.filter(call => call.status !== 'refused');
  for (const check of checks) {
    const problem = policyProblem(check, calls, state);
    if (problem) return problem;
  }
}

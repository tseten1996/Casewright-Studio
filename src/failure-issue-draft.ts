import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type ScenarioAssertion, validateAssertions } from './assertions.js';
import { urlCredentials } from './blueprint.js';
import { holdsPrivateValue, privateName } from './cassette.js';
import { deliver, deliveryText, type Integration, integrationErrors } from './integrations.js';
import { scenarioDigest, type Scenario, validateScenario } from './scenario.js';
import { replaceValues, type ScenarioRunResult, typedValues } from './scenario-runner.js';
import { emptyReport, scrubText, secretsFromEnv } from './scrubber.js';
import { isFieldValueAction, sensitive, sensitiveSegment, sensitiveWorkflowValue } from './sensitive.js';
import { holdsSharedCredential } from './shared-credentials.js';
import { triageScenarioFailure, type ScenarioHistory, type ScenarioTriage, type ScenarioVerdict } from './triage.js';

export type FailureIssueDraft = { title: string; body: string; commit: string; scenarioDigest: string };

export type FailureIssueInput = {
  scenario: unknown;
  run: ScenarioRunResult;
  // The full SHA of the application commit that was tested.
  commit: unknown;
  history?: ScenarioHistory;
  // Extra values to scrub. Configured keys and values the plan types are always included.
  secrets?: string[];
};

const commitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const marker = '[REDACTED]';
const hiddenCharacters = /[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const terminalCodes = /\x1b\[[\d;?]*[ -/]*[@-~]/g;
const lineEnds = /[^\P{Cc}\t]|[\p{Zl}\p{Zp}]/gu;

const causes: Record<ScenarioVerdict, string> = {
  'app-defect': 'Application defect',
  'contract-drift': 'Contract drift',
  'dependency-failure': 'Dependency failure',
  'ai-regression': 'Agent regression',
  flaky: 'Flaky scenario',
  undetermined: 'Undetermined failure',
};

// Only these fields state what an assertion expects. Any other field could hold a received value.
const expectedFields: Record<ScenarioAssertion['check'], string[]> = {
  equals: ['value'], schema: ['schema'], threshold: ['op', 'value'], matches: ['pattern', 'flags'], oneOf: ['values'],
};

// Evidence is untrusted. Parts with another shape are left out, and the message still describes the failure.
const checks = z.array(z.looseObject({
  check: z.enum(['equals', 'schema', 'threshold', 'matches', 'oneOf']), path: z.string(), passed: z.boolean(),
}));
const evidenceSchema = z.object({
  steps: z.array(z.object({
    name: z.string(), method: z.string(), path: z.string(), status: z.number().optional(), assertions: checks,
  })).default([]).catch([]),
  dbAssertions: z.array(z.object({ name: z.string(), count: z.number().optional(), results: checks })).default([]).catch([]),
  failedStep: z.int().positive().optional().catch(undefined),
});
type Evidence = z.infer<typeof evidenceSchema>;
type Clean = (text: string, max?: number) => string;

// The cassette rules skip weak values, because plans and traces may use such words. An issue does not need them.
// Before a colon, these names are usually prose, such as "Reset: failed", so there only the cassette rules apply.
const proseName = /^(?:session|auth|magic[-_]?link|reset|key|bearer|credentials?)$/i;

function credentialName(name: string) {
  // Logs can write a header as headers.X-Auth-Key, as curl's -HX-Auth-Key or, as CGI does, HTTP_X_AUTH_KEY.
  const header = name.slice(name.lastIndexOf('.') + 1).replaceAll('_', '-').replace(/^(?:-H)?(?:http-)?/i, '');
  return privateName(name) || privateName(header) || /(?:cookie|authorization|sess(?:ion)?[-_]?id)$/i.test(name);
}

function namesCredential(text: string) {
  const quoted = text.matchAll(/["'`”’]([^"'`“”‘’\\\n]{1,100})\\*["'`”’]\]?\s*[:=]\s*(?!null\b|\\*["']\[REDACTED\]\\*["'])(?=\S)/g);
  // Includes query parameters, such as "session_id=x" and "user[session_id]=x", and names in Markdown bold.
  const plain = text.matchAll(/(?<![\w.-])([\w.-]+)[\]*]*(=|\s*[:=])\s*(?=\S)/g);
  return [...quoted].some(([, name]) => credentialName(name.trim())) ||
    [...plain].some(([, name, separator]) => credentialName(name) && (separator === '=' || !proseName.test(name)));
}

function holdsCredential(text: string) {
  // Logs can escape line breaks and slashes, or percent encode a URL.
  const decoded = text.replace(/\\+[nrt]/g, '\n').replaceAll('\\/', '/').replace(/%([2-7][\da-f])/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  return holdsPrivateValue(text, holdsSharedCredential) || [text, decoded].some(form => urlCredentials.test(form) || namesCredential(form));
}

function cleaner(secrets: string[], typed: string[]): Clean {
  // Remove hidden characters first, because one inside a secret would stop it from being recognized.
  const visible = (text: string) => text.replace(terminalCodes, '').replace(hiddenCharacters, '');
  const [knownSecrets, knownTyped] = [secrets, typed].map(values => values.map(visible));
  return (input, max = 160) => {
    // Removing a line break or a known value can change the name before a credential, so also check the text as it came.
    if (holdsCredential(input.replace(terminalCodes, '').replace(lineEnds, '\n'))) return marker;
    const report = emptyReport();
    const text = scrubText(replaceValues(visible(input), knownSecrets, knownTyped, report) as string, report);
    if (sensitiveWorkflowValue(text) || holdsCredential(text)) return marker;
    // Shorten last, so that a cut cannot hide part of a secret from the checks above.
    return text.length > max ? text.slice(0, max - 1).toWellFormed() + '…' : text;
  };
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

// A longer fence than any in the text keeps untrusted text from ending the block. Mentions and links stay inactive inside it.
function block(language: string, lines: string[]) {
  const text = lines.join('\n');
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));
  return [fence + language, text, fence].join('\n');
}

function valueText(value: unknown, clean: Clean) {
  return oneLine(clean(JSON.stringify(value, (key, child) => {
    if (child !== null && sensitiveSegment(key)) return marker;
    return typeof child === 'string' ? clean(child, Infinity) : child;
  })));
}

function expectation(result: Evidence['steps'][number]['assertions'][number], clean: Clean) {
  const { check, path } = result;
  const expected = Object.fromEntries(expectedFields[check].filter(key => key in result).map(key => [key, result[key]]));
  try {
    // Also refuses unknown fields inside a schema and values of sensitive fields.
    validateAssertions([{ check, path, ...expected }]);
  } catch {
    return 'not available';
  }
  return valueText(expected, clean);
}

function failedChecks({ steps, dbAssertions }: Evidence, clean: Clean): string[] {
  const sources = [
    ...steps.map(({ name, status, assertions }) => ({ name, results: assertions, actual: { '/status': status } })),
    ...dbAssertions.map(({ name, count, results }) => ({ name, results, actual: { '/count': count } })),
  ];
  return sources.flatMap(({ name, results, actual }) => results.filter(({ passed }) => !passed)
    .map(result => [
      // No colon after the name, because "Create token:" would look like a credential.
      `${oneLine(clean(name))} (${result.check} at ${oneLine(clean(result.path)) || 'the whole result'})`,
      `- expected: ${expectation(result, clean)}`,
      // Runners leave out other received values, because they can be private.
      `+ actual: ${clean(String((actual as Record<string, number>)[result.path] ?? 'not recorded'))}`,
    ].join('\n')));
}

function reproduction(scenario: Scenario, { steps, failedStep }: Evidence, clean: Clean): string[] {
  if (steps.length) return steps.map(({ method, path }) => oneLine(clean(`${method} ${path}`)));
  if (scenario.kind === 'browser') {
    const { url, steps: planned } = scenario.payload;
    return ['open ' + clean(url), ...planned.slice(0, failedStep).map(({ action, locator, value }) => [
      action, ...(locator ? [valueText(locator, clean)] : []),
      ...(value && !isFieldValueAction(action) ? [valueText(value, clean)] : []),
    ].join(' '))];
  }
  const { payload } = scenario;
  if ('query' in payload) return [clean(payload.query, 1000)];
  if ('prompt' in payload) return [clean(payload.prompt, 1000)];
  return [clean(payload.url)];
}

function causeLines({ verdict, evidence }: ScenarioTriage, clean: Clean) {
  const { source, status, rule, passes, failures } = evidence;
  return [
    `**${causes[verdict]}** (\`${verdict}\`). Fixed triage rules chose this cause. Confirm it before fixing.`, '',
    ...(source ? [`- Failed part: ${source}`] : []),
    ...(status ? [`- Response: HTTP ${clean(String(status))}`] : []),
    ...(rule ? [`- Agent rule: \`${oneLine(clean(rule)).replaceAll('`', '')}\``] : []),
    `- Earlier runs of this version: ${passes} passed, ${failures} failed`,
  ];
}

// Returns a draft only. A person must review its exact text before it is exported or sent.
export async function draftFailureIssue({ scenario: input, run, commit, history, secrets = [] }: FailureIssueInput): Promise<FailureIssueDraft> {
  const sha = commitSha.safeParse(commit);
  if (!sha.success) throw new Error('Give the full commit SHA that was tested.');
  const scenario = validateScenario(input);
  if (run.verdict !== 'failed' || run.scenarioDigest !== scenarioDigest(scenario))
    throw new Error('Choose a failed run of this scenario version.');
  const triage = await triageScenarioFailure(run, history);
  const evidence = evidenceSchema.parse(run.evidence);
  const clean = cleaner([...secretsFromEnv([]), ...secrets], typedValues(scenario));

  const failed = failedChecks(evidence, clean);
  const { changes } = triage.evidence;
  const steps = reproduction(scenario, evidence, clean);
  // The caps keep the draft within the delivery limit.
  const maxChecks = 10, maxChanges = 20, maxSteps = 20;
  const more = (count: number, text: string) => count > 0 ? ['', `${count} ${text}`] : [];
  const body = [
    `- Commit: \`${sha.data}\``, `- Scenario digest: \`${run.scenarioDigest}\``, '',
    '### Root cause', '', ...causeLines(triage, clean), '',
    '### Failure', '', block('text', [clean(run.message ?? 'The run gave no message.', 1000)]),
    ...(failed.length ? ['', block('diff', failed.slice(0, maxChecks))] : []),
    ...more(failed.length - maxChecks, 'more failed checks are not shown.'), '',
    '### Affected components', '',
    changes.length
      ? block('text', changes.slice(0, maxChanges).map(({ kind, key }) => `${kind} ${oneLine(clean(key))}`))
      : 'The graph links no known change to this scenario.',
    ...more(changes.length - maxChanges, 'more components are not shown.'), '',
    '### Steps to reproduce', '',
    '1. Check out the commit above and start the application.',
    '2. Open the scenario with the digest above in Casewright. Review and approve it.',
    '3. Run it. It fails at the end of these steps:', '',
    block('text', steps.slice(-maxSteps)),
    ...more(steps.length - maxSteps, 'earlier steps are not shown.'),
  ].join('\n');
  return { title: `${causes[triage.verdict]}: ${oneLine(clean(scenario.payload.title))}`, body, commit: sha.data, scenarioDigest: run.scenarioDigest };
}

// A person can edit the title and body, so check them again before each use.
const visibleText = z.string().refine(text => text.trim() !== '' && text.search(hiddenCharacters) < 0);
const draftSchema = z.strictObject({
  title: visibleText.max(256).refine(title => !/[\n\t]/.test(title)),
  body: visibleText, commit: commitSha, scenarioDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(({ body, commit, scenarioDigest }) => body.includes(commit) && body.includes(scenarioDigest));

function checkedDraft(input: unknown): FailureIssueDraft {
  const { data } = draftSchema.safeParse(input);
  if (!data) throw Object.assign(new Error('Invalid issue draft.'), { status: 400 });
  return data;
}

function digest({ title, body, commit, scenarioDigest }: FailureIssueDraft) {
  return createHash('sha256').update(JSON.stringify([title, body, commit, scenarioDigest])).digest('hex');
}

export function failureIssueDigest(draft: unknown): string {
  return digest(checkedDraft(draft));
}

// Refuses text that may hold a secret or a redaction.
function issueText({ title, body }: FailureIssueDraft) {
  const text = deliveryText([block('text', [title]), '', body].join('\n'));
  if (holdsCredential(text)) throw Object.assign(new Error(integrationErrors.summarySecret), { status: 400 });
  return text;
}

// Take the digest from the stored human approval. Never compute it from the draft being exported.
export function approvedFailureIssue(input: unknown, approvedDigest: unknown) {
  const draft = checkedDraft(input);
  const draftDigest = digest(draft);
  if (draftDigest !== approvedDigest) throw new Error('Review and approve this version of the issue draft first.');
  const { commit, scenarioDigest } = draft;
  return { link: { draftDigest, commit, scenarioDigest }, text: issueText(draft) };
}

// Sends a draft as a comment on an allow-listed issue. It never creates an issue.
// Only a person may confirm, so do not offer send to agents or MCP clients.
export function failureIssueDelivery(integration: Integration) {
  const pending = new Map<string, { draftDigest: string; destination: string }>();
  return {
    // Show the returned text and destination to the person who confirms.
    review(input: unknown, destination: string) {
      const draft = checkedDraft(input);
      const text = issueText(draft);
      const confirmation = randomUUID();
      pending.set(confirmation, { draftDigest: digest(draft), destination });
      if (pending.size > 16) pending.delete(pending.keys().next().value);
      return { confirmation, destination, text };
    },
    async send({ draft: input, destination, confirmation, confirm }: {
      draft: unknown; destination: unknown; confirmation: unknown; confirm: unknown;
    }) {
      const reviewed = pending.get(confirmation as string);
      // Each confirmation allows one attempt.
      pending.delete(confirmation as string);
      const draft = checkedDraft(input);
      if (confirm !== true || reviewed?.destination !== destination || reviewed.draftDigest !== digest(draft))
        throw Object.assign(new Error('Review and confirm this issue draft again.'), { status: 403 });
      return deliver(integration, destination, issueText(draft));
    },
  };
}

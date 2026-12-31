import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type ScenarioAssertion, validateAssertions } from './assertions.js';
import { urlCredentials } from './blueprint.js';
import { holdsPrivateValue, privateName } from './cassette.js';
import { deliver, deliveryText, type Integration, integrationErrors } from './integrations.js';
import { isAssertion, resolveRowSteps, type Step } from './plan.js';
import { scenarioDigest, type Scenario, validateScenario } from './scenario.js';
import { replaceValues, type ScenarioRunResult, typedValues } from './scenario-runner.js';
import { emptyReport, scrubText, secretsFromEnv } from './scrubber.js';
import { configuredSecrets, isFieldValueAction, sensitive, sensitiveSegment, sensitiveWorkflowValue } from './sensitive.js';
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
const failedStep = z.int().positive().optional().catch(undefined);
const evidenceSchema = z.object({
  steps: z.array(z.object({
    name: z.string(), method: z.string(), path: z.string(), status: z.number().optional(), assertions: checks,
  })).default([]).catch([]),
  dbAssertions: z.array(z.object({ name: z.string(), count: z.number().optional(), results: checks })).default([]).catch([]),
  failedStep,
  // One result for each data row of a browser plan, in the same order.
  rows: z.array(z.object({ passed: z.boolean(), message: z.string().optional().catch(undefined), failedStep })).default([]).catch([]),
});
type Evidence = z.infer<typeof evidenceSchema>;
type Clean = {
  text(input: string, max?: number): string;
  // One line without the characters in "drop".
  line(input: string, drop?: string): string;
};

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

// Stands for a character reference that the cassette rules do not read as HTML does.
const unknownCharacter = '\ufffd';

// Markdown shows a character reference outside code, such as "&#119;", as its character.
function decodeReferences(text: string) {
  return text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi, reference => {
    let decoded = reference;
    // The cassette rules know the names for ASCII and Latin-1. They pass each level of decoding to the check and end
    // with the character. They drop a hidden character after decoding it, but an unknown name at once.
    holdsPrivateValue(reference, layer => {
      decoded = layer || (decoded === reference ? unknownCharacter : '');
      return false;
    });
    // They also read "&gtdot;" as ">dot;", ignore the case of names, as in "&Colon;", and read wide spaces as plain ones.
    const isMisread = /^&[a-z]/i.test(reference) && (/^(?:.+;| )$/.test(decoded) || (decoded && /[A-Z]/.test(reference)));
    return isMisread ? unknownCharacter : decoded;
  });
}

// Finds a known value in decoded text. An unknown character can stand for nothing visible, or for one symbol of the value
// with any mark that combines with it. Every other character must be the same.
function holdsDecoded(decoded: string, value: string) {
  const characters = [...value];
  const isSymbol = (character = '') => /[^a-z\d]/i.test(character);
  // The number of characters of the value that the text so far can end with.
  let matched = new Set([0]);
  for (const character of decoded) {
    const next = new Set([0]);
    for (const count of matched) {
      if (character === unknownCharacter) {
        next.add(count);
        if (isSymbol(characters[count])) next.add(count + 1);
        if (isSymbol(characters[count]) && /[\p{M}\u200a]/u.test(characters[count + 1] ?? '')) next.add(count + 2);
      } else if (character === characters[count]) next.add(count + 1);
    }
    if (next.has(characters.length)) return true;
    matched = next;
  }
  return false;
}

function cleaner(secrets: string[], typed: string[]): Clean {
  // Remove hidden characters first, because one inside a secret would stop it from being recognized.
  const visible = (text: string) => text.replace(terminalCodes, '').replace(hiddenCharacters, '');
  const [knownSecrets, knownTyped] = [secrets, typed].map(values => values.map(visible));
  // A short typed value counts only as a whole word, which replaceKnown checks.
  const longKnown = [...knownSecrets, ...knownTyped.filter(value => value.length >= 4)].filter(Boolean);
  function clean(input: string, max: number, format = (text: string) => text) {
    // Removing a line break or a known value can change the name before a credential, so also check the text as it came.
    if (holdsCredential(input.replace(terminalCodes, '').replace(lineEnds, '\n'))) return marker;
    const report = emptyReport();
    const replaceKnown = (text: string) => replaceValues(text, knownSecrets, knownTyped, report) as string;
    // Formatting can split a known value or put one together, so replace them before and after it.
    const text = scrubText(replaceKnown(format(replaceKnown(visible(input)))), report);
    const decoded = decodeReferences(text);
    if (sensitiveWorkflowValue(text) || holdsCredential(text)) return marker;
    if (decoded !== text && (replaceKnown(decoded) !== decoded || longKnown.some(value => holdsDecoded(decoded, value)))) return marker;
    // Shorten last, so that a cut cannot hide part of a secret from the checks above.
    return text.length > max ? text.slice(0, max - 1).toWellFormed() + '…' : text;
  }
  return {
    text: (input, max = 160) => clean(input, max),
    line: (input, drop = '') => clean(input, 160, text => oneLine(drop ? text.replaceAll(drop, '') : text)),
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
  return clean.line(JSON.stringify(value, (key, child) => {
    if (child !== null && sensitiveSegment(key)) return marker;
    return typeof child === 'string' ? clean.text(child, Infinity) : child;
  }));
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
      `${clean.line(name)} (${result.check} at ${clean.line(result.path) || 'the whole result'})`,
      `- expected: ${expectation(result, clean)}`,
      // Runners leave out other received values, because they can be private.
      `+ actual: ${clean.line(String((actual as Record<string, number>)[result.path] ?? 'not recorded'))}`,
    ].join('\n')));
}

function stepText({ action, method, path, status, locator, value }: Step, clean: Clean) {
  return [
    action, ...[method, path, status].filter(part => part !== undefined).map(part => clean.line(String(part))),
    ...(locator ? [valueText(locator, clean)] : []),
    ...(value && !isFieldValueAction(action) ? [valueText(value, clean)] : []),
  ].join(' ');
}

// The browser steps that ran, up to the failed one. A plan with data rows failed at the first failed row.
function browserRun(scenario: Scenario, { rows, failedStep }: Evidence) {
  if (scenario.kind !== 'browser') return;
  const { steps, rows: data = [] } = scenario.payload;
  const index = rows.findIndex(({ passed }) => !passed);
  if (index < 0) return { steps: steps.slice(0, failedStep), failed: steps[failedStep - 1], failedStep };
  const last = rows[index].failedStep;
  const resolved = resolveRowSteps(steps, data[index]?.values ?? {});
  // Without a failed step, the row stopped before the first one.
  return { row: index + 1, message: rows[index].message, steps: resolved.slice(0, last ?? 0), failed: resolved[last - 1], failedStep: last };
}
type BrowserRun = ReturnType<typeof browserRun>;

function failedStepCheck(run: BrowserRun, clean: Clean): string[] {
  if (!run?.failed || !isAssertion(run.failed)) return [];
  return [`Step ${run.failedStep}\n- expected: ${stepText(run.failed, clean)}\n+ actual: not recorded`];
}

function reproduction(scenario: Scenario, { steps }: Evidence, run: BrowserRun, clean: Clean): string[] {
  if (steps.length) return steps.map(({ method, path }) => clean.line(`${method} ${path}`));
  const { payload } = scenario;
  if (run && 'url' in payload)
    return [...(run.row ? [`use data row ${run.row}`] : []), 'open ' + clean.line(payload.url), ...run.steps.map(step => stepText(step, clean))];
  if ('query' in payload) return [clean.text(payload.query, 1000)];
  if ('prompt' in payload) return [clean.text(payload.prompt, 1000)];
  return [clean.text(payload.url)];
}

function causeLines({ verdict, evidence }: ScenarioTriage, clean: Clean) {
  const { source, status, rule, passes, failures } = evidence;
  return [
    `**${causes[verdict]}** (\`${verdict}\`). Fixed triage rules chose this cause. Confirm it before fixing.`, '',
    ...(source ? [`- Failed part: ${source}`] : []),
    ...(status ? [`- Response: HTTP ${clean.line(String(status))}`] : []),
    ...(rule ? [`- Agent rule: \`${clean.line(rule, '`')}\``] : []),
    `- Earlier runs of this version: ${passes} passed, ${failures} failed`,
  ];
}

const header = (commit: string, scenarioDigest: string) => `- Commit: \`${commit}\`\n- Scenario digest: \`${scenarioDigest}\`\n`;

// Returns a draft only. A person must review its exact text before it is exported or sent.
export async function draftFailureIssue({ scenario: input, run, commit, history, secrets = [] }: FailureIssueInput): Promise<FailureIssueDraft> {
  const sha = commitSha.safeParse(commit);
  if (!sha.success) throw new Error('Give the full commit SHA that was tested.');
  const scenario = validateScenario(input);
  if (run.verdict !== 'failed' || run.scenarioDigest !== scenarioDigest(scenario))
    throw new Error('Choose a failed run of this scenario version.');
  const triage = await triageScenarioFailure(run, history);
  const evidence = evidenceSchema.parse(run.evidence);
  const knownSecrets = [...secretsFromEnv([]), ...secrets];
  const clean = cleaner(knownSecrets, typedValues(scenario));

  const browser = browserRun(scenario, evidence);
  const failed = [...failedChecks(evidence, clean), ...failedStepCheck(browser, clean)];
  const { changes } = triage.evidence;
  const steps = reproduction(scenario, evidence, browser, clean);
  // The caps keep the draft within the delivery limit.
  const maxChecks = 10, maxChanges = 20, maxSteps = 20;
  const more = (count: number, text: string) => count > 0 ? ['', `${count} ${text}`] : [];
  const body = [
    '### Root cause', '', ...causeLines(triage, clean), '',
    '### Failure', '', block('text', [clean.text(run.message ?? browser?.message ?? 'The run gave no message.', 1000)]),
    ...(failed.length ? ['', block('diff', failed.slice(0, maxChecks))] : []),
    ...more(failed.length - maxChecks, 'more failed checks are not shown.'), '',
    '### Affected components', '',
    changes.length
      ? block('text', changes.slice(0, maxChanges).map(({ kind, key }) => `${kind} ${clean.line(key)}`))
      : 'The graph links no known change to this scenario.',
    ...more(changes.length - maxChanges, 'more components are not shown.'), '',
    '### Steps to reproduce', '',
    '1. Check out the commit above and start the application.',
    '2. Open the scenario with the digest above in Casewright. Review and approve it.',
    '3. Run it. It fails at the end of these steps:', '',
    block('text', steps.slice(-maxSteps)),
    ...more(steps.length - maxSteps, 'earlier steps are not shown.'),
  ].join('\n');
  // The parts are clean, but a known secret can still span two of them.
  const checked = (text: string) => replaceValues(text, knownSecrets, [], emptyReport()) as string;
  return {
    title: checked(`${causes[triage.verdict]}: ${clean.line(scenario.payload.title)}`),
    body: `${header(sha.data, run.scenarioDigest)}\n${checked(body)}`, commit: sha.data, scenarioDigest: run.scenarioDigest,
  };
}

// A person can edit the title and body, so check them again before each use.
const visibleText = z.string().refine(text => text.trim() !== '' && text.search(hiddenCharacters) < 0);
const draftSchema = z.strictObject({
  title: visibleText.max(256).refine(title => !/[\n\t]/.test(title)),
  body: visibleText, commit: commitSha, scenarioDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(({ body, commit, scenarioDigest }) => body.startsWith(header(commit, scenarioDigest)));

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

// Markdown leaves these marks and, outside code, tags out of the text that a reader sees.
const withoutMarks = (text: string) => text.replace(/[`*_~\\]|\p{Cf}/gu, '');

function holdsConfiguredSecret(text: string) {
  const secrets = configuredSecrets().map(withoutMarks).filter(Boolean);
  return [text, text.replace(/<[^<>]*>/g, '')].some(form => {
    const [shown, decoded] = [form, decodeReferences(form)].map(withoutMarks);
    return secrets.some(secret => shown.includes(secret) || (decoded !== shown && holdsDecoded(decoded, secret)));
  });
}

// Refuses text that may hold a secret, personal data or a redaction.
function issueText({ title, body }: FailureIssueDraft) {
  const text = deliveryText([block('text', [title]), '', body].join('\n'));
  if (holdsCredential(text) || holdsConfiguredSecret(text)) throw Object.assign(new Error(integrationErrors.summarySecret), { status: 400 });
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

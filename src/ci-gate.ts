import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { agentSpecDigest } from './agent-eval.js';
import { guardScenario } from './assertion-guard.js';
import { evaluateAssertions, validateAssertions } from './assertions.js';
import { replayCassette } from './cassette.js';
import { localOrigin } from './local-runner.js';
import { proofStore } from './proof-store.js';
import { scenarioDigest, toPlan } from './scenario.js';
import {
  agentRunner, ApprovalRequiredError, browserRunner, RunnerRegistry, runScenario, type ScenarioRunResult,
  StaleApprovalError,
} from './scenario-runner.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const amount = z.number().min(0);
const tokenCount = z.int().min(0);
const metricValues = z.strictObject({ tokens: amount, costUsd: amount, latencyMs: amount });
// The scenario, assertions, specification and cassette are checked by their own modules.
const scenarioEntry = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  scenario: z.unknown(), assertions: z.unknown().default([]),
};
const entries = <T extends z.ZodType<{ id: string }>>(entry: T) => z.array(entry).min(1).max(1000)
  .refine(list => new Set(list.map(({ id }) => id)).size === list.length);

const suiteSchema = z.strictObject({
  format: z.literal('casewright-ci-suite/v1'),
  scenarios: entries(z.strictObject({ ...scenarioEntry, spec: z.unknown().optional(), cassette: z.unknown().optional() })),
});
const baselineSchema = z.strictObject({
  format: z.literal('casewright-ci-baseline/v1'),
  prices: z.strictObject({ inputPerMillion: amount, outputPerMillion: amount }),
  // The share by which each metric of a scenario may rise, where 0.1 is ten percent.
  tolerance: metricValues,
  // Limits for the whole suite.
  budgets: metricValues,
  scenarios: entries(z.strictObject({
    ...scenarioEntry,
    approval: z.strictObject({ scenario: digest, assertions: digest, spec: digest.optional() }).optional(),
    metrics: z.strictObject({ input: tokenCount, output: tokenCount, latencyMs: amount }).optional(),
  })),
});
type SuiteEntry = z.infer<typeof suiteSchema>['scenarios'][number];
type Baseline = z.infer<typeof baselineSchema>;
type Approval = Baseline['scenarios'][number]['approval'];

export type CiGateConfig = {
  suite: unknown;
  // Holds the human approvals, so take it from the protected branch and not from the change under test.
  baseline: unknown;
  // Setting this allows browser scenarios to run on that loopback application.
  appOrigin?: string;
  proofs?: Pick<ReturnType<typeof proofStore>, 'saveRun'>;
  signal?: AbortSignal;
};

export type CiGateFinding = {
  rule: 'unapproved' | 'weakened-assertion' | 'missing-scenario' | 'failed-scenario' | 'regression' | 'budget';
  // Missing for a budget, which covers the whole suite.
  scenario?: string;
  message: string;
};
type Usage = { input: number; output: number };
type Metrics = z.infer<typeof metricValues>;
type ScenarioReport = {
  id: string;
  verdict: 'passed' | 'failed' | 'not run';
  // What a person approves by copying it to the baseline.
  digests?: Approval;
  metrics?: Usage & Metrics;
  proofId?: string;
};
export type CiGateReport = {
  schema: 'casewright.ci-gate/v1';
  passed: boolean;
  totals: Metrics & { passRate: number };
  budgets: Metrics;
  scenarios: ScenarioReport[];
  findings: CiGateFinding[];
};

function parse<T>(schema: z.ZodType<T>, input: unknown, name: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  // Zod can quote unknown keys, so name only the known path.
  const field = [name, result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
  throw new Error(`${field} is missing, duplicated, unsupported or has an unknown field.`);
}

/** The digests that a person approves. The scenario digest does not cover the assertions or the specification. */
export function approvalDigests({ scenario, assertions = [], spec }: { scenario?: unknown; assertions?: unknown; spec?: unknown }): Approval {
  return {
    scenario: scenarioDigest(scenario),
    assertions: createHash('sha256').update(JSON.stringify(validateAssertions(assertions))).digest('hex'),
    ...(spec !== undefined && { spec: agentSpecDigest(spec) }),
  };
}

function weakenedAssertions(before: SuiteEntry | Baseline['scenarios'][number], after: SuiteEntry) {
  const envelope = ({ scenario, assertions }: typeof before) => ({ ...scenario as object, assertions });
  return guardScenario(envelope(before), envelope(after)).findings
    .filter(finding => finding.severity === 'weakening')
    .map(({ kind, baseline, proposed }) => `${kind}: ${(baseline ?? proposed).summary}`);
}

function runnersFor({ spec, cassette }: SuiteEntry, approvedSpecDigest: string | undefined, appOrigin: string | undefined) {
  const registry = new RunnerRegistry();
  registry.register(agentRunner({ spec, approvedSpecDigest, source: () => {
    if (cassette === undefined) throw new Error('Add a recorded cassette for this agent scenario.');
    return { session: replayCassette(cassette) };
  } }));
  registry.register({ kind: 'browser', async run(scenario, context) {
    if (!appOrigin) throw new Error('Pass --app-origin to run browser scenarios on a local application.');
    // The demo worker does not block requests to other origins, as the local runner does.
    if (toPlan(scenario).url === '/demo') throw new Error('Use an absolute URL on the --app-origin application instead of /demo.');
    return browserRunner({ demoOrigin: '', appOrigin }).run(scenario, context);
  } });
  return registry;
}

const metricNames = ['tokens', 'costUsd', 'latencyMs'] as const;
const usageSchema = z.object({ graph: z.object({ usage: z.object({ input: tokenCount, output: tokenCount }) }) });

function priced({ input, output }: Usage, latencyMs: number, { inputPerMillion, outputPerMillion }: Baseline['prices']): Metrics {
  return { tokens: input + output, costUsd: (input * inputPerMillion + output * outputPerMillion) / 1_000_000, latencyMs };
}

// Only agent scenarios use a model. Returns undefined when an agent run has no usable token counts.
function usageOf({ kind, evidence }: ScenarioRunResult): Usage | undefined {
  return kind === 'agent' ? usageSchema.safeParse(evidence).data?.graph.usage : { input: 0, output: 0 };
}

// Rounding must not fail a value that is exactly at its limit.
function exceeds(value: number, limit: number) {
  return value - limit > 16 * Number.EPSILON * Math.max(value, limit);
}

const shown = (value: number) => String(Number(value.toPrecision(12)));

function regressions(before: Metrics, after: Metrics, tolerance: Metrics) {
  return metricNames.flatMap(name => {
    const limit = before[name] * (1 + tolerance[name]);
    if (!exceeds(after[name], limit)) return [];
    return [`${name} rose from ${shown(before[name])} to ${shown(after[name])}, past the allowed ${shown(limit)}.`];
  });
}

async function checkScenario(
  entry: SuiteEntry, approved: Baseline['scenarios'][number] | undefined, { prices, tolerance }: Baseline, config: CiGateConfig,
) {
  const { id, scenario, assertions } = entry;
  const report: ScenarioReport = { id, verdict: 'not run' };
  const findings: CiGateFinding[] = [];
  const fail = (rule: CiGateFinding['rule'], message: string) => findings.push({ rule, scenario: id, message });
  try {
    report.digests = approvalDigests(entry);
    if (approved) for (const message of weakenedAssertions(approved, entry)) fail('weakened-assertion', message);
    if (!approved?.approval) throw new ApprovalRequiredError();
    if (!isDeepStrictEqual(approved.approval, report.digests)) throw new StaleApprovalError();
    if (findings.length) return { report, findings };

    const registry = runnersFor(entry, approved.approval.spec, config.appOrigin);
    const run = await runScenario(scenario, {
      registry, approvedDigest: approved.approval.scenario, signal: config.signal, proofs: config.proofs,
    });
    report.verdict = 'failed';
    if (run.proofId) report.proofId = run.proofId;
    const usage = usageOf(run);
    if (usage) report.metrics = { ...usage, ...priced(usage, run.durationMs, prices) };
    if (run.verdict !== 'passed') {
      fail('failed-scenario', run.message ?? 'The scenario failed.');
      return { report, findings };
    }
    for (const { check, path, passed } of evaluateAssertions(run.evidence, assertions))
      if (!passed) fail('failed-scenario', `Assertion failed: ${check} ${path}`);
    if (!report.metrics) fail('failed-scenario', 'The run did not report its token counts.');
    if (findings.length) return { report, findings };

    report.verdict = 'passed';
    if (!approved.metrics) {
      fail('regression', 'The baseline has no metrics for this scenario. Review the reported metrics and add them.');
      return { report, findings };
    }
    const before = priced(approved.metrics, approved.metrics.latencyMs, prices);
    for (const message of regressions(before, report.metrics, tolerance)) fail('regression', message);
  } catch (error) {
    const unapproved = error instanceof ApprovalRequiredError || error instanceof StaleApprovalError;
    fail(unapproved ? 'unapproved' : 'failed-scenario', String(error?.message ?? error));
  }
  return { report, findings };
}

export async function runCiGate(input: CiGateConfig): Promise<CiGateReport> {
  // Copy the input before the first await, so later changes by the caller cannot replace what was approved.
  const config = { ...input, suite: structuredClone(input.suite), baseline: structuredClone(input.baseline) };
  const suite = parse(suiteSchema, config.suite, 'CI suite');
  const baseline = parse(baselineSchema, config.baseline, 'CI baseline');
  if (config.appOrigin !== undefined && !localOrigin(config.appOrigin))
    throw new Error('Use http://127.0.0.1:PORT with a port from 1024 to 65535 as the application origin.');

  const scenarios: ScenarioReport[] = [];
  const findings: CiGateFinding[] = [];
  for (const { id } of baseline.scenarios) {
    if (!suite.scenarios.some(entry => entry.id === id))
      findings.push({ rule: 'missing-scenario', scenario: id, message: 'The suite no longer contains this scenario.' });
  }
  for (const entry of suite.scenarios) {
    const result = await checkScenario(entry, baseline.scenarios.find(({ id }) => id === entry.id), baseline, config);
    scenarios.push(result.report);
    findings.push(...result.findings);
  }

  const { budgets, prices } = baseline;
  const sum = (name: 'input' | 'output' | 'latencyMs') => scenarios.reduce((total, { metrics }) => total + (metrics?.[name] ?? 0), 0);
  // Price the summed tokens, so rounding errors do not add up.
  const spent = priced({ input: sum('input'), output: sum('output') }, sum('latencyMs'), prices);
  for (const name of metricNames) {
    if (exceeds(spent[name], budgets[name]))
      findings.push({ rule: 'budget', message: `${name} for the suite is ${shown(spent[name])}, over the budget of ${shown(budgets[name])}.` });
  }
  const passRate = scenarios.filter(({ verdict }) => verdict === 'passed').length / scenarios.length;
  return {
    schema: 'casewright.ci-gate/v1', passed: !findings.length, totals: { passRate, ...spent }, budgets, scenarios, findings,
  };
}

// Encode ASCII punctuation so GitHub cannot interpret links, mentions or HTML in untrusted text.
function plain(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 300)
    .replace(/[!-/:-@[-`{-~]/g, character => `&#${character.charCodeAt(0)};`);
}

export function ciGateMarkdown({ passed, totals, budgets, scenarios, findings }: CiGateReport): string {
  const cells = (metrics?: Metrics) => metricNames.map(name => metrics ? shown(metrics[name]) : '—').join(' | ');
  return [
    `## Casewright CI gate: ${passed ? 'passed' : 'failed'}`, '',
    '| Scenario | Result | Tokens | Cost (USD) | Latency (ms) |',
    '| --- | --- | --- | --- | --- |',
    ...scenarios.map(({ id, verdict, metrics }) => `| ${id} | ${verdict} | ${cells(metrics)} |`),
    `| **Suite total** | ${shown(totals.passRate * 100)}% passed | ${cells(totals)} |`,
    `| **Budget** | | ${cells(budgets)} |`,
    ...findings.length ? ['', '### Findings', ''] : [],
    ...findings.map(({ rule, scenario, message }) => `- **${rule}**${scenario ? ` ${scenario}` : ''}: ${plain(message)}`),
  ].join('\n');
}

const usageText = 'Usage: node dist/build/src/ci-gate.js --suite FILE --baseline FILE [--app-origin http://127.0.0.1:PORT] [--proof-dir DIR]';

function readOptions() {
  const text = { type: 'string' } as const;
  try {
    const { values } = parseArgs({ options: { suite: text, baseline: text, 'app-origin': text, 'proof-dir': text } });
    if (values.suite && values.baseline) return values;
  } catch {
    // Parser messages quote the arguments, so do not repeat them.
  }
  throw new Error(usageText);
}

async function readJson(path: string, name: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    // Parser messages quote the file, so do not repeat them.
    throw new Error(`Could not read the ${name} as JSON.`);
  }
}

async function main() {
  const options = readOptions();
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop.abort());
  const report = await runCiGate({
    suite: await readJson(options.suite, 'suite'), baseline: await readJson(options.baseline, 'baseline'),
    appOrigin: options['app-origin'], signal: stop.signal,
    proofs: options['proof-dir'] ? proofStore(resolve(options['proof-dir'])) : undefined,
  });
  console.log(JSON.stringify(report, null, 2));
  console.error(ciGateMarkdown(report));
  if (report.passed) process.exitCode = 0;
}

// Resolve links first. Otherwise a linked path would skip the gate and still exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = 1;
  await main().catch(error => console.error(error.message));
}

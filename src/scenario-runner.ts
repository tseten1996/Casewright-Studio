import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { agentSpecDigest, runAgentScenario, type AgentSource, validateAgentSpec } from './agent-eval.js';
import { type ApiRunOptions, runApiScenario } from './api-runner.js';
import { type DbAdapter, dbAssertionsDigest, runDbAssertions } from './db-assertions.js';
import type { DemoWorkerInput, DemoWorkerOutput } from './demo-worker.js';
import { runLocal } from './local-runner.js';
import type { Plan } from './plan.js';
import type { proofStore } from './proof-store.js';
import { emptyReport, mergeReports, scrubHar, scrubText, secretsFromEnv, type ScrubKind, type ScrubReport } from './scrubber.js';
import { type Scenario, scenarioDigest, toPlan, validateScenario } from './scenario.js';
import { browserEnvironment, sensitiveSegment } from './sensitive.js';
import type { traceStore } from './traces.js';
import { runVoiceScenario, type VoiceRunOptions } from './voice-eval.js';

export type ScenarioRunContext = { signal: AbortSignal };

// Runner output is untrusted. runScenario scrubs it before anyone else reads it.
export type ScenarioRunOutcome = { passed: boolean; message?: string; evidence?: Record<string, unknown> };

export interface ScenarioRunner {
  kind: Scenario['kind'];
  run(scenario: Scenario, context: ScenarioRunContext): Promise<ScenarioRunOutcome>;
}

export type ScenarioRunResult = {
  schema: 'casewright.scenario-run/v1';
  kind: Scenario['kind'];
  scenarioDigest: string;
  verdict: 'passed' | 'failed' | 'cancelled';
  cause?: 'timed out' | 'runner error';
  message?: string;
  startedAt: string;
  durationMs: number;
  evidence: Record<string, unknown>;
  scrub: ScrubReport;
  // Set when the result was saved as a Proof Pack.
  proofId?: string;
};

export class ApprovalRequiredError extends Error {
  constructor() {
    super('Review and approve this scenario before running it.');
  }
}

export class StaleApprovalError extends Error {
  constructor() {
    super('The scenario changed after approval. Review and approve this version.');
  }
}

export class RunnerRegistry {
  private runners = new Map<Scenario['kind'], ScenarioRunner>();

  register(runner: ScenarioRunner) {
    if (this.runners.has(runner.kind)) throw new Error(`A runner is already registered for ${runner.kind} scenarios.`);
    this.runners.set(runner.kind, runner);
  }

  get(kind: Scenario['kind']) {
    const runner = this.runners.get(kind);
    if (!runner) throw new Error(`No runner is registered for ${kind} scenarios.`);
    return runner;
  }
}

type Traces = Pick<ReturnType<typeof traceStore>, 'save'>;

// Killing the worker alone would leave Playwright running.
function killTree(child: ChildProcess) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group already exited.
  }
}

async function runDemoWorker(plan: Plan, demoOrigin: string, signal: AbortSignal, traces?: Traces) {
  const cwd = await mkdtemp(join(tmpdir(), 'casewright-scenario-'));
  try {
    const report = await new Promise<DemoWorkerOutput['report']>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Run cancelled.'));
      const child = fork(new URL('./demo-worker.js', import.meta.url), [], {
        cwd, env: { ...browserEnvironment(), TMPDIR: cwd, TMP: cwd, TEMP: cwd },
        execArgv: [], detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let output: DemoWorkerOutput = { error: 'The demo worker stopped unexpectedly.' };
      const stop = () => killTree(child);
      signal.addEventListener('abort', stop, { once: true });
      child.on('message', (message: DemoWorkerOutput) => { output = message; });
      child.once('error', () => {
        signal.removeEventListener('abort', stop);
        reject(new Error('Could not start the demo worker.'));
      });
      child.once('close', () => {
        signal.removeEventListener('abort', stop);
        if (output.report) resolve(output.report);
        else reject(new Error(output.error));
      });
      child.send({ plan, demoOrigin, trace: traces && join(cwd, 'trace.zip') } satisfies DemoWorkerInput, () => {});
    });
    // The worker leaves the raw trace in this folder. The store scrubs it before keeping it.
    if (report.trace) report.trace = await traces.save(report.trace).catch(() => null);
    return report;
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Origins come from the server configuration, never from a scenario.
export function browserRunner({ demoOrigin, appOrigin = '', traces }: {
  demoOrigin: string; appOrigin?: string; traces?: Traces;
}): ScenarioRunner {
  return {
    kind: 'browser',
    async run(scenario, { signal }) {
      const plan = toPlan(scenario);
      if (plan.steps.some(step => step.action === 'screenshot'))
        throw new Error('Screenshot checks need a reviewed baseline. Run this plan in Studio.');
      if (plan.url === '/demo' && plan.rows) throw new Error('The demo cannot run data rows.');
      // The runners call save without a signal, so a stopped run would still publish its trace.
      const cancellable = traces && { save: (path: string) => traces.save(path, signal) };
      const { passed, message, ...evidence } = plan.url === '/demo'
        ? await runDemoWorker(plan, demoOrigin, signal, cancellable)
        : { message: undefined, ...await runLocal(plan, appOrigin, signal, undefined, cancellable) };
      return { passed, message, evidence };
    },
  };
}

// The scenario digest does not cover the specification, so it needs its own stored human approval.
export function agentRunner({ spec, approvedSpecDigest, source }: {
  spec: unknown; approvedSpecDigest: string | undefined;
  // Called once per run, because a replay session plays only once.
  source: () => AgentSource;
}): ScenarioRunner {
  return {
    kind: 'agent',
    async run(scenario, { signal }) {
      if (!approvedSpecDigest) throw new Error('Review and approve this agent specification before running it.');
      const checked = validateAgentSpec(spec);
      if (agentSpecDigest(checked) !== approvedSpecDigest)
        throw new Error('The agent specification changed after approval. Review and approve this version.');
      const { passed, violation, graph, faults } = await runAgentScenario(scenario, checked, source(), signal);
      return { passed, message: violation?.message, evidence: { ...(violation && { rule: violation.rule }), graph, ...(faults && { faults }) } };
    },
  };
}

// The specification holds the requests, so it needs its own stored human approval beside the scenario's.
export function apiRunner({ appOrigin, spec, approved, credentials, faults }: {
  appOrigin: string; spec: unknown;
} & Pick<ApiRunOptions, 'approved' | 'credentials' | 'faults'>): ScenarioRunner {
  return {
    kind: 'api',
    async run(scenario, { signal }) {
      const { passed, message, steps, faults: injected } = await runApiScenario(
        scenario, spec, { origin: appOrigin, approved, credentials, faults }, signal);
      return { passed, message, evidence: { steps, ...(injected && { faults: injected }) } };
    },
  };
}

// The specification holds the caller's words, so it needs its own stored human approval beside the scenario's.
export function voiceRunner({ spec, ...options }: { spec: unknown } & VoiceRunOptions): ScenarioRunner {
  return {
    kind: 'voice',
    async run(scenario, { signal }) {
      const { passed, message, ...evidence } = await runVoiceScenario(scenario, spec, options, signal);
      return { passed, message, evidence };
    },
  };
}

export type PostDbAssertions = {
  specs: unknown;
  // Take this from the stored human approval. Never compute it from the checks being run.
  approvedDigest: string | undefined;
  adapter: DbAdapter;
  // See runDbAssertions. A person must confirm that the database is disposable.
  confirmDisposableWrites?: boolean;
};

function withDbAssertions(runner: ScenarioRunner, hook: PostDbAssertions, deadline: number): ScenarioRunner {
  const { specs, approvedDigest, adapter, confirmDisposableWrites } = hook;
  if (!approvedDigest) throw new Error('Review and approve these database checks before running them.');
  // Run the approved copy, so a later change to the input has no effect.
  const checked = structuredClone(specs);
  if (dbAssertionsDigest(checked, confirmDisposableWrites) !== approvedDigest)
    throw new Error('The database checks changed after approval. Review and approve this version.');
  return {
    kind: runner.kind,
    async run(scenario, { signal }) {
      const outcome = await runner.run(scenario, { signal });
      if (outcome?.passed !== true || signal.aborted) return outcome;
      const { passed, message, checks } = await runDbAssertions(
        checked, adapter, { confirmDisposableWrites, signal, deadline });
      return { passed, message: message ?? outcome.message, evidence: { ...outcome.evidence, dbAssertions: checks } };
    },
  };
}

export type ScenarioRunOptions = {
  registry: RunnerRegistry;
  // Take this from the stored human approval. Never compute it from the scenario being run.
  approvedDigest: string | undefined;
  signal?: AbortSignal;
  timeoutMs?: number;
  // Extra values to scrub. Configured keys and values the plan types are always included.
  secrets?: string[];
  // Checks the database after the scenario passes.
  postDbAssertions?: PostDbAssertions;
  // Saves the scrubbed result as a Proof Pack.
  proofs?: Pick<ReturnType<typeof proofStore>, 'saveRun'>;
};

const maxTimeout = 7_200_000;
// The local runner needs up to 1.5 seconds to stop its worker, then removes its files.
const abortGrace = 3000;
const unresponsive = new Error('The runner did not confirm that it stopped.');

const marker = '[REDACTED]';

const outcomeSchema = z.object({
  passed: z.boolean(), message: z.string().default(''), evidence: z.record(z.string(), z.unknown()).default({}),
});

export function typedValues(scenario: Scenario) {
  if (scenario.kind !== 'browser') return [];
  const { steps, rows = [] } = scenario.payload;
  return [
    ...steps.flatMap(step => step.action === 'fill' ? [step.value] : []),
    ...rows.flatMap(row => Object.values(row.values)),
  ];
}

function redact(report: ScrubReport, kind: ScrubKind) {
  report.redactions[kind] = (report.redactions[kind] ?? 0) + 1;
  return marker;
}

// The shared scrubber skips secrets under eight characters because it must keep trace files readable.
// Runner evidence has no such format to protect.
export function replaceValues(input: unknown, secrets: string[], typed: string[], report: ScrubReport) {
  const usable = (value: string) => value && value !== marker;
  // Replacing a typed "1" inside every number and name would destroy the evidence, so match it as a word.
  const words = typed.filter(value => usable(value) && value.length < 4 && !secrets.includes(value));
  const parts = [...secrets, ...typed].filter(value => usable(value) && !words.includes(value));
  const pattern = new RegExp([...parts, ...words].sort((a, b) => b.length - a.length).map(value => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return words.includes(value) ? `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])` : escaped;
  }).join('|') || '(?!)', 'gu');

  const replace = (value: string) => redact(report, secrets.includes(value) ? 'env-secret' : 'fill-value');
  const text = (value: string) => value.split(marker).map(part => part.replace(pattern, replace)).join(marker);

  function visit(value: unknown): unknown {
    if (typeof value === 'string') return text(value);
    if (typeof value === 'number') return parts.includes(String(value)) ? replace(String(value)) : value;
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [text(key), visit(child)]));
  }
  return visit(input);
}

function sanitize(outcome: ScenarioRunOutcome, secrets: string[], typed: string[]) {
  try {
    // A JSON copy drops undefined fields and accessors, which the scrubber rejects.
    const { passed, message, evidence } = outcomeSchema.parse(JSON.parse(JSON.stringify(outcome)));
    // Scrub the contents only, so a secret that matches a result field cannot rename it.
    const options = { secrets: [...secrets, ...typed] };
    const fields = emptyReport();
    // Hide sensitive fields first. The steps below can rename the keys that identify them.
    const visible = JSON.parse(JSON.stringify(evidence, (key, value) =>
      value !== null && sensitiveSegment(key) ? redact(fields, 'token') : value));
    const { har, report } = scrubHar(visible, options);
    const scrub = mergeReports(fields, report);
    return {
      passed, message: replaceValues(scrubText(message, scrub, options), secrets, typed, scrub) as string,
      evidence: replaceValues(har, secrets, typed, scrub) as Record<string, unknown>, scrub,
    };
  } catch {
    // Parser messages can quote the output, so do not repeat them.
    throw new Error('The runner returned an invalid result.');
  }
}

async function invoke(runner: ScenarioRunner, scenario: Scenario, signal: AbortSignal) {
  const abandoned = Promise.withResolvers<never>();
  let grace: NodeJS.Timeout;
  const wait = () => { grace = setTimeout(() => abandoned.reject(unresponsive), abortGrace); };
  signal.addEventListener('abort', wait, { once: true });
  try {
    return await Promise.race([runner.run(scenario, { signal }), abandoned.promise]);
  } finally {
    clearTimeout(grace);
    signal.removeEventListener('abort', wait);
  }
}

export async function runScenario(input: unknown, options: ScenarioRunOptions): Promise<ScenarioRunResult> {
  if (!options.approvedDigest) throw new ApprovalRequiredError();
  const scenario = validateScenario(input);
  const digest = scenarioDigest(scenario);
  if (digest !== options.approvedDigest) throw new StaleApprovalError();
  const registered = options.registry.get(scenario.kind);
  const { timeoutMs = 120_000 } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeout)
    throw new Error(`Choose a deadline from 1 to ${maxTimeout} ms.`);

  const secrets = [...secretsFromEnv([]), ...options.secrets ?? []];
  const typed = typedValues(scenario);
  const expired = new Error(`The run exceeded its ${timeoutMs} ms deadline.`);
  const deadline = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const runner = options.postDbAssertions
    ? withDbAssertions(registered, options.postDbAssertions, start + timeoutMs) : registered;
  const timer = setTimeout(() => deadline.abort(expired), timeoutMs);
  let output: ReturnType<typeof sanitize>, cause: ScenarioRunResult['cause'], note = '';
  try {
    const outcome = signal.aborted ? { passed: false } : await invoke(runner, scenario, signal).finally(() => {
      // Blocking work can delay the timer past the end of the run. An earlier cancellation keeps its reason.
      if (performance.now() - start >= timeoutMs) deadline.abort(expired);
    });
    output = sanitize(outcome, secrets, typed);
  } catch (error) {
    cause = 'runner error';
    if (error === unresponsive) note = ' ' + unresponsive.message;
    output = sanitize({ passed: false, message: String(error?.message ?? 'The runner failed.') }, secrets, typed);
  } finally {
    clearTimeout(timer);
  }

  let verdict: ScenarioRunResult['verdict'] = output.passed ? 'passed' : 'failed';
  let { message } = output;
  // A stopped run proves nothing, whatever the runner returned. Keep only its partial evidence.
  if (signal.aborted) {
    const timedOut = signal.reason === expired;
    verdict = timedOut ? 'failed' : 'cancelled';
    cause = timedOut ? 'timed out' : undefined;
    message = (timedOut ? expired.message : 'Run cancelled.') + note;
  }
  const result: ScenarioRunResult = {
    schema: 'casewright.scenario-run/v1', kind: scenario.kind, scenarioDigest: digest, verdict,
    ...(cause && { cause }), ...(message && { message }), startedAt,
    durationMs: Math.round(performance.now() - start), evidence: output.evidence, scrub: output.scrub,
  };
  if (options.proofs) result.proofId = await options.proofs.saveRun(result);
  return result;
}

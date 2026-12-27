import { z } from 'zod';
import { runLocal } from './local-runner.js';
import { type proofStore, shortRedactor } from './proof-store.js';
import { runDemo } from './runner.js';
import { scrubHar, secretsFromEnv, type ScrubReport } from './scrubber.js';
import { type Scenario, scenarioDigest, toPlan, validateScenario } from './scenario.js';
import type { traceStore } from './traces.js';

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

// Origins come from the server configuration, never from a scenario.
export function browserRunner({ demoOrigin, appOrigin = '', traces }: {
  demoOrigin: string; appOrigin?: string; traces?: Pick<ReturnType<typeof traceStore>, 'save'>;
}): ScenarioRunner {
  return {
    kind: 'browser',
    async run(scenario, { signal }) {
      const plan = toPlan(scenario);
      if (plan.steps.some(step => step.action === 'screenshot'))
        throw new Error('Screenshot checks need a reviewed baseline. Run this plan in Studio.');
      if (plan.url === '/demo' && plan.rows) throw new Error('The demo cannot run data rows.');
      // The demo runner takes no signal, but it stops itself after 25 seconds.
      const { passed, message, ...evidence } = plan.url === '/demo'
        ? await runDemo(plan, demoOrigin, false, traces)
        : { message: undefined, ...await runLocal(plan, appOrigin, signal, undefined, traces) };
      return { passed, message, evidence };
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
  // Saves the scrubbed result as a Proof Pack.
  proofs?: Pick<ReturnType<typeof proofStore>, 'saveRun'>;
};

const maxTimeout = 7_200_000;
// The local runner needs up to 1.5 seconds to stop its worker, then removes its files.
const abortGrace = 3000;
const unresponsive = new Error('The runner did not confirm that it stopped.');

const outcomeSchema = z.object({
  passed: z.boolean(), message: z.string().optional(), evidence: z.record(z.string(), z.unknown()).default({}),
});

function typedValues(scenario: Scenario) {
  if (scenario.kind !== 'browser') return [];
  const { steps, rows = [] } = scenario.payload;
  return [
    ...steps.flatMap(step => step.action === 'fill' ? [step.value] : []),
    ...rows.flatMap(row => Object.values(row.values)),
  ];
}

function sanitize(outcome: ScenarioRunOutcome, secrets: string[], typed: string[]) {
  try {
    // A JSON copy drops undefined fields and accessors, which the scrubber rejects.
    const plain = outcomeSchema.parse(JSON.parse(JSON.stringify(outcome)));
    const { har, report: scrub } = scrubHar(plain, { secrets: [...secrets, ...typed] });
    const clean = shortRedactor(typed, secrets, scrub);
    const output: z.infer<typeof outcomeSchema> = JSON.parse(JSON.stringify(har, clean));
    return { ...output, scrub };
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
  const runner = options.registry.get(scenario.kind);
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
  const timer = setTimeout(() => deadline.abort(expired), timeoutMs);
  let output: ReturnType<typeof sanitize>, cause: ScenarioRunResult['cause'], note = '';
  try {
    const outcome = signal.aborted ? { passed: false } : await invoke(runner, scenario, signal);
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

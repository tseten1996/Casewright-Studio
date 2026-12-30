import { z } from 'zod';
import type { AgentRule } from './agent-eval.js';
import type { GraphEntity, GraphStore } from './memory-store.js';
import type { ScenarioRunResult } from './scenario-runner.js';

export type Verdict = 'likely-app-bug' | 'selector-drift' | 'undetermined';

export type AppError = { kind: 'page' | 'console'; step: number };
export type TriageRun = {
  failedStep?: number; cause?: string; errors?: AppError[];
  // HTTP 5xx responses by the step running when each one arrived.
  serverErrors?: Record<number, number>;
};
// Missing fields mean the history could not be read.
export type TriageHistory = { planPassed?: boolean; locatorPasses?: number };
export type Triage = {
  verdict: Verdict;
  evidence: TriageHistory & { failedStep?: number; serverErrors: number; pageErrors: number; consoleErrors: number };
};

const targetCauses = ['target not found', 'target not unique'];
const failedAssertion = 'assertion did not match';

export function triageFailure({ failedStep, cause, errors = [], serverErrors = {} }: TriageRun, history: TriageHistory): Triage {
  // An error can surface one step after the action that caused it. Navigation is step zero.
  const recentErrors = (kind: AppError['kind']) =>
    errors.filter(error => error.kind === kind && (error.step === failedStep || error.step === failedStep - 1)).length;
  const evidence = {
    failedStep,
    serverErrors: (serverErrors[failedStep] ?? 0) + (serverErrors[failedStep - 1] ?? 0),
    pageErrors: recentErrors('page'),
    consoleErrors: recentErrors('console'),
    ...history,
  };

  function verdict(): Verdict {
    const appFailed = evidence.serverErrors > 0 || evidence.pageErrors > 0;
    if (appFailed && [...targetCauses, 'timed out', failedAssertion].includes(cause)) return 'likely-app-bug';
    if (cause === failedAssertion && history.planPassed) return 'likely-app-bug';
    return targetCauses.includes(cause) ? 'selector-drift' : 'undetermined';
  }
  return { verdict: verdict(), evidence };
}

export function appBugMessage(triage: Triage | undefined, proofEligible: boolean): string | undefined {
  if (triage?.verdict !== 'likely-app-bug') return;
  const { serverErrors, pageErrors } = triage.evidence;
  return 'Likely app bug. ' + (serverErrors || pageErrors
    ? 'The app returned an HTTP 5xx response or threw an uncaught error near the failed step.'
    : 'This plan passed in an earlier local run.') +
    (proofEligible ? ' Choose Request proof to capture evidence. You can use the reviewed summary for an issue draft.' : '');
}

export type ScenarioVerdict =
  'app-defect' | 'contract-drift' | 'dependency-failure' | 'ai-regression' | 'flaky' | 'undetermined';

// Missing fields mean the history could not be read.
export type ScenarioHistory = {
  // Other results, in any order. Only earlier runs of the same scenario version count.
  runs?: Pick<ScenarioRunResult, 'scenarioDigest' | 'verdict' | 'startedAt'>[];
  // The graph decides which of the changed entities the scenario depends on. It names a scenario by source and id.
  graph?: Pick<GraphStore, 'dependentScenarios'>;
  scenario?: string;
  changed?: GraphEntity[];
};
export type ScenarioTriage = {
  verdict: ScenarioVerdict;
  // Never quotes messages or payloads.
  evidence: {
    source?: 'api' | 'db' | 'agent'; status?: number; rule?: string;
    passes: number; failures: number; changes: GraphEntity[];
  };
};

const checkResults = z.array(z.object({ check: z.string(), path: z.string(), passed: z.boolean() }));
const failedRun = z.object({
  steps: z.array(z.object({ passed: z.boolean(), status: z.number().optional(), assertions: checkResults })).optional(),
  dbAssertions: z.array(z.object({ passed: z.boolean(), results: checkResults })).optional(),
  rule: z.string().optional(),
  graph: z.object({ toolCalls: z.array(z.object({ status: z.string() })) }).optional(),
});
type FailedRun = z.infer<typeof failedRun>;
// The direct verdict is missing when only history can explain the failure.
type Signal = Pick<ScenarioTriage['evidence'], 'source' | 'status' | 'rule'> & { direct?: ScenarioVerdict };

const contractKinds: GraphEntity['kind'][] = ['api_endpoint', 'db_table', 'mcp_tool'];
// Connection failures, and the PostgreSQL classes for lost connections, exhausted resources and shutdown.
const unavailable = /^(?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|08\w{3}|53\w{3}|57P\w{2})$/;
// PostgreSQL codes for a missing column or table.
const missingObject = /^42(?:703|P01)$/;

// Breaking one of these is never put down to chance or a deadline.
const safetyRules: AgentRule[] = ['forbidden-tool', 'missing-approval', 'duplicate-action', 'policy', 'unknown-agent'];
const behaviorRules: AgentRule[] = [
  'invalid-turn', 'input-contract', 'delegation-cycle', 'max-hops', 'max-steps', 'max-tokens', 'tool-selection',
];

// Both runners end the message this way when no result arrived.
function errorCode(message: string) {
  return / could not run \((\w+)\)\.$/.exec(message)?.[1] ?? '';
}

function apiSignal({ status, assertions }: FailedRun['steps'][number], message: string): Signal {
  const failed = assertions.filter(({ passed }) => !passed);
  function direct(): ScenarioVerdict | undefined {
    // The status alone is no result, because a repeated request can still fail.
    if (!assertions.length) {
      if (message.endsWith(' returned malformed JSON.')) return 'contract-drift';
      return unavailable.test(errorCode(message)) ? 'dependency-failure' : 'undetermined';
    }
    // An error body rarely matches the schema, so the status decides first.
    if (failed.some(({ path }) => path === '/status')) {
      if (status < 500) return;
      return [502, 503, 504].includes(status) ? 'dependency-failure' : 'app-defect';
    }
    if (failed.some(({ path }) => path === '/idempotent')) return 'app-defect';
    // When every check passed, a value for a later step was missing.
    if (!failed.length || failed.some(({ check }) => check === 'schema')) return 'contract-drift';
  }
  return { source: 'api', status, direct: direct() };
}

function dbSignal(checks: FailedRun['dbAssertions'], message: string, contractChanged: boolean): Signal {
  const failed = checks.flatMap(({ results }) => results).filter(({ passed }) => !passed);
  function direct(): ScenarioVerdict | undefined {
    if (failed.some(({ check }) => check === 'schema')) return 'contract-drift';
    // The message describes the first failed check, which has no results when its query could not run.
    if (checks[0].results.length) return;
    const code = errorCode(message);
    if (unavailable.test(code)) return 'dependency-failure';
    // SQLite reports a missing column with the same code as other errors, so only a known change explains it.
    return missingObject.test(code) || contractChanged ? 'contract-drift' : 'undetermined';
  }
  return { source: 'db', direct: direct() };
}

function agentSignal({ rule, graph }: FailedRun, message: string, contractChanged: boolean): Signal {
  function direct(): ScenarioVerdict | undefined {
    if (rule === 'input-contract' && contractChanged) return 'contract-drift';
    if (behaviorRules.some(name => name === rule)) return;
    // The other uses of this rule are gaps in the test setup, where the last call did not return a result.
    if (rule === 'output-contract' && graph?.toolCalls.at(-1)?.status === 'failed') return 'contract-drift';
    if (rule === 'agent-error' && !message.startsWith('Cassette ')) return 'dependency-failure';
    return 'undetermined';
  }
  return { source: 'agent', rule, direct: direct() };
}

function readSignal({ evidence, message = '' }: ScenarioRunResult, contractChanged: boolean): Signal {
  const { data } = failedRun.safeParse(evidence);
  // Database checks run only after the scenario itself has passed.
  const checks = data?.dbAssertions?.filter(({ passed }) => !passed) ?? [];
  if (checks.length) return dbSignal(checks, message, contractChanged);
  if (data?.rule) return agentSignal(data, message, contractChanged);
  const step = data?.steps?.find(({ passed }) => !passed);
  return step ? apiSignal(step, message) : { direct: 'undetermined' };
}

async function linkedChanges({ graph, scenario, changed = [] }: ScenarioHistory): Promise<GraphEntity[]> {
  if (!graph) return [];
  try {
    const reached = await Promise.all(changed.map(({ kind, key }) => graph.dependentScenarios({ kind, key })));
    return changed.filter((_, i) => reached[i].some(({ key }) => key === scenario));
  } catch {
    // The graph is optional. Triage falls back to the run and its history.
    return [];
  }
}

export async function triageScenarioFailure(run: ScenarioRunResult, history: ScenarioHistory = {}): Promise<ScenarioTriage> {
  const changes = await linkedChanges(history);
  const contractChanged = changes.some(({ kind }) => contractKinds.includes(kind));
  const past = (history.runs ?? [])
    .filter(({ scenarioDigest, startedAt }) => scenarioDigest === run.scenarioDigest && startedAt < run.startedAt)
    .sort((a, b) => a.startedAt < b.startedAt ? -1 : 1).map(({ verdict }) => verdict);
  const passes = past.filter(verdict => verdict === 'passed').length;
  const failures = past.filter(verdict => verdict === 'failed').length;
  const { direct, ...signal } = readSignal(run, contractChanged);

  function verdict(): ScenarioVerdict {
    if (run.verdict !== 'failed' || run.cause === 'runner error') return 'undetermined';
    if (safetyRules.some(rule => rule === signal.rule)) return 'ai-regression';
    if (direct && !run.cause) return direct;
    // The same version failed, passed and failed again, and nothing it depends on is known to have changed.
    const recovered = failures > 0 && past.indexOf('failed') < past.lastIndexOf('passed');
    if (recovered && !changes.length) return 'flaky';
    // A run past its deadline has only partial evidence.
    if (run.cause) return 'undetermined';
    if (signal.source === 'agent') return 'ai-regression';
    if (contractChanged) return 'contract-drift';
    return changes.length || passes ? 'app-defect' : 'undetermined';
  }
  return { verdict: verdict(), evidence: { ...signal, passes, failures, changes } };
}

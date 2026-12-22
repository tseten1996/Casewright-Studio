export function validateK(input: unknown): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > 10)
    throw new RangeError('k must be an integer from 1 through 10.');
  return input;
}

export type EvalAttemptResult = {
  pageErrors?: number;
  requests?: { method: string; path: string; step: number | null; status: number | null }[];
  passed: boolean;
  failedStep?: number;
  cause?: string;
  durationMs?: number;
};
type RunnerOutput = Omit<EvalAttemptResult, 'requests' | 'pageErrors'> & {
  requests?: unknown;
  pageErrors?: unknown;
};
export type EvalRunner<T extends RunnerOutput = EvalAttemptResult> =
  (attempt: number, signal: AbortSignal) => Promise<T>;
export type EvalAttempt = Omit<EvalAttemptResult, 'requests'> & { attempt: number; httpErrors: number; pageErrors: number };
export type EvalReport = {
  k: number;
  attempts: EvalAttempt[];
  passes: number;
  failures: number;
  passRate: number;
  passAtK: boolean;
  allPassed: boolean;
  flaky: boolean;
  durationMs: { min: number; median: number; max: number; mean: number } | null;
  causes: Record<string, number>;
  failedSteps: Record<string, number>;
  slowAttempts: number[];
  httpErrors: { attempts: number; responses: number };
  pageErrors: { attempts: number; total: number };
  cancelled: boolean;
};

const causes = new Set([
  'target not found', 'target not unique', 'assertion did not match',
  'timed out', 'blocked network request', 'unknown',
]);

// Preserve the original enumerable shape when diagnostics are empty, including
// on cancelled runs. JSON reports always include all diagnostic fields.
function withDiagnostics<T extends object, D extends object>(base: T, fields: D, empty: boolean): T & D {
  const result = Object.assign(base, fields);
  if (empty) {
    for (const key of Object.keys(fields)) Object.defineProperty(result, key, { enumerable: false });
    Object.defineProperty(result, 'toJSON', { value: () => ({ ...result, ...fields }) });
  }
  return result;
}

function summarize(attempt: number, result: RunnerOutput): EvalAttempt {
  const { passed, failedStep, cause, durationMs } = result;
  const httpErrors = Array.isArray(result.requests)
    ? result.requests.slice(0, 500).filter(r => Number.isInteger(r?.status) && r.status >= 400).length
    : 0;
  const count = result.pageErrors;
  const pageErrors = typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
  const entry: EvalAttempt = withDiagnostics(
    { attempt, passed: passed === true }, { httpErrors, pageErrors }, !httpErrors && !pageErrors,
  );
  if (Number.isSafeInteger(failedStep) && failedStep > 0) entry.failedStep = failedStep;
  if (cause !== undefined) entry.cause = causes.has(cause) ? cause : 'unknown';
  if (Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= Number.MAX_SAFE_INTEGER)
    entry.durationMs = durationMs;
  return entry;
}

function durationStats(attempts: EvalAttempt[]): EvalReport['durationMs'] {
  const times = attempts.map(a => a.durationMs).filter(ms => ms !== undefined).sort((a, b) => a - b);
  if (!times.length) return null;
  const middle = Math.floor(times.length / 2);
  return {
    min: times[0],
    median: times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2,
    max: times[times.length - 1],
    mean: times.reduce((sum, ms) => sum + ms, 0) / times.length,
  };
}

export async function runEval(input: unknown, run: EvalRunner<RunnerOutput>, signal: AbortSignal): Promise<EvalReport> {
  const k = validateK(input);
  const attempts: EvalAttempt[] = [];
  for (let attempt = 1; attempt <= k && !signal.aborted; attempt++) {
    try {
      attempts.push(summarize(attempt, await run(attempt, signal)));
    } catch {
      if (signal.aborted) break;
      attempts.push(summarize(attempt, { passed: false, cause: 'unknown' }));
    }
  }

  const passes = attempts.filter(result => result.passed).length;
  const failures = attempts.length - passes;
  const causes: Record<string, number> = {};
  const failedSteps: Record<string, number> = {};
  const httpErrors = { attempts: 0, responses: 0 };
  const pageErrors = { attempts: 0, total: 0 };
  for (const entry of attempts) {
    const { httpErrors: responses, passed, cause = 'unknown', failedStep } = entry;
    if (entry.pageErrors) pageErrors.attempts++;
    pageErrors.total += entry.pageErrors;
    if (responses) httpErrors.attempts++;
    httpErrors.responses += responses;
    if (passed) continue;
    causes[cause] = (causes[cause] ?? 0) + 1;
    if (failedStep !== undefined) failedSteps[failedStep] = (failedSteps[failedStep] ?? 0) + 1;
  }
  const durationMs = durationStats(attempts);
  const slowAttempts = attempts
    .filter(a => durationMs && a.durationMs !== undefined && a.durationMs > 2 * durationMs.median)
    .map(a => a.attempt);
  return withDiagnostics({
    k, attempts, passes, failures, passRate: attempts.length ? passes / attempts.length : 0,
    passAtK: passes > 0, allPassed: passes === k, flaky: passes > 0 && failures > 0,
    durationMs, cancelled: signal.aborted,
  }, { httpErrors, pageErrors, slowAttempts, causes, failedSteps },
  !failures && !httpErrors.attempts && !pageErrors.attempts && !slowAttempts.length);
}

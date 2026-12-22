export function validateK(input: unknown): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > 10)
    throw new RangeError('k must be an integer from 1 through 10.');
  return input;
}

export type EvalAttemptResult = {
  passed: boolean;
  failedStep?: number;
  cause?: string;
  durationMs?: number;
};
export type EvalRunner = (attempt: number, signal: AbortSignal) => Promise<EvalAttemptResult>;
export type EvalAttempt = EvalAttemptResult & { attempt: number };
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
  cancelled: boolean;
};

const causes = new Set([
  'target not found', 'target not unique', 'assertion did not match',
  'timed out', 'blocked network request', 'unknown',
]);

function summarize(attempt: number, result: EvalAttemptResult): EvalAttempt {
  const { passed, failedStep, cause, durationMs } = result;
  const entry: EvalAttempt = { attempt, passed: passed === true };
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

export async function runEval(input: unknown, run: EvalRunner, signal: AbortSignal): Promise<EvalReport> {
  const k = validateK(input);
  const attempts: EvalAttempt[] = [];
  for (let attempt = 1; attempt <= k && !signal.aborted; attempt++) {
    try {
      attempts.push(summarize(attempt, await run(attempt, signal)));
    } catch {
      if (signal.aborted) break;
      attempts.push({ attempt, passed: false, cause: 'unknown' });
    }
  }

  const passes = attempts.filter(result => result.passed).length;
  const failures = attempts.length - passes;
  return {
    k, attempts, passes, failures, passRate: attempts.length ? passes / attempts.length : 0,
    passAtK: passes > 0, allPassed: passes === k, flaky: passes > 0 && failures > 0,
    durationMs: durationStats(attempts), cancelled: signal.aborted,
  };
}

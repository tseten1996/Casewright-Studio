export type Verdict = 'likely-app-bug' | 'selector-drift' | 'undetermined';

export type AppError = { kind: 'page' | 'console'; step: number };
export type TriageRun = {
  failedStep?: number; cause?: string;
  requests?: { step: number | null; status: number | null }[]; errors?: AppError[];
};
// Missing fields mean the history could not be read.
export type TriageHistory = { planPassed?: boolean; locatorPasses?: number };
export type Triage = {
  verdict: Verdict;
  evidence: TriageHistory & { failedStep?: number; serverErrors: number; pageErrors: number; consoleErrors: number };
};

const targetCauses = ['target not found', 'target not unique'];
const failedAssertion = 'assertion did not match';

export function triageFailure({ failedStep, cause, requests = [], errors = [] }: TriageRun, history: TriageHistory): Triage {
  // An error can surface one step after the action that caused it. Navigation is step zero.
  const recent = (step: number | null) => (step ?? 0) === failedStep || (step ?? 0) === failedStep - 1;
  const recentErrors = (kind: AppError['kind']) => errors.filter(error => error.kind === kind && recent(error.step)).length;
  const evidence = {
    failedStep,
    serverErrors: requests.filter(({ step, status }) => status >= 500 && status <= 599 && recent(step)).length,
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

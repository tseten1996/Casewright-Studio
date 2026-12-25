export function passAtKRate(evals: { passAtK: boolean }[]) {
  return evals.length ? evals.filter(row => row.passAtK).length / evals.length : 0;
}

export function rollingFlakyRate(evals: { flaky: boolean }[], window: number) {
  if (!Number.isInteger(window) || window < 1) throw new RangeError('Expected a positive window');
  let count = 0;
  return evals.map((row, i) => {
    if (row.flaky) count++;
    if (i >= window && evals[i - window].flaky) count--;
    return count / Math.min(window, i + 1);
  });
}

export function groupByPlan<T extends { planDigest: string }>(evals: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of evals) {
    const group = groups.get(row.planDigest);
    if (group) group.push(row);
    else groups.set(row.planDigest, [row]);
  }
  return groups;
}

export type Evaluation = {
  created: string;
  k: number;
  planDigest: string;
  label: string | null;
  passes: number;
  failures: number;
  passRate: number;
  passAtK: boolean;
  flaky: boolean;
  medianMs: number | null;
  causes: Record<string, number>;
  /** The merged pull request number, when the API returns one. */
  pull?: number;
};

export function outcome({ passAtK, flaky }: Pick<Evaluation, 'passAtK' | 'flaky'>) {
  if (flaky) return 'flaky';
  return passAtK ? 'pass' : 'fail';
}

export const outcomeColors = { pass: 'var(--chart-1)', flaky: 'var(--chart-2)', fail: 'var(--chart-5)' };

/** The first evaluation of each distinct pull request number, in row order. */
export function pullMarkers(evals: Pick<Evaluation, 'created' | 'pull'>[]) {
  const markers = new Map<number, { pull: number; created: string; index: number }>();
  for (const [index, { created, pull }] of evals.entries()) {
    if (pull === undefined || !Number.isSafeInteger(pull) || pull < 1 || markers.has(pull)) continue;
    markers.set(pull, { pull, created, index });
  }
  return [...markers.values()];
}

export const percent = (rate: number) => Math.round(rate * 100) + '%';

/** The exact attempt counts behind a rounded pass rate. A cancelled evaluation can have none. */
export function passCount({ passes, failures, passRate }: Pick<Evaluation, 'passes' | 'failures' | 'passRate'>) {
  const completed = passes + failures;
  if (!completed) return 'no completed attempts';
  return `${passes} of ${completed} completed attempts passed (${percent(passRate)})`;
}

export const knownCauses = ['target not unique', 'target not found', 'assertion did not match', 'timed out', 'blocked network request', 'unknown'];

/** Failed attempts by cause: known causes in their fixed order, then any other name the API returns. */
export function causeTotals(evals: Pick<Evaluation, 'causes'>[]) {
  const counts = new Map(knownCauses.map(cause => [cause, 0]));
  for (const { causes } of evals)
    for (const [cause, count] of Object.entries(causes)) counts.set(cause, (counts.get(cause) ?? 0) + count);
  return [...counts].map(([cause, count]) => ({ cause, count }));
}

/** Active causes from most to least frequent. The sort is stable, so ties keep the causeTotals order. */
export function activeCauses(evals: Pick<Evaluation, 'causes'>[]) {
  return causeTotals(evals).filter(({ count }) => count > 0).sort((a, b) => b.count - a.count);
}

function healthStatus(met: number, flaky: number, total: number) {
  if (met < total) return 'missed';
  return flaky ? 'flaky' : 'passed';
}

export function evalHealth(evals: Pick<Evaluation, 'passAtK' | 'flaky' | 'causes'>[]) {
  if (!evals.length) return null;
  const total = evals.length;
  const met = evals.filter(row => row.passAtK).length;
  const flaky = evals.filter(row => row.flaky).length;
  return { status: healthStatus(met, flaky, total), met, flaky, total, topCause: activeCauses(evals).at(0) } as const;
}

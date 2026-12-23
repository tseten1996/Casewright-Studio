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
  passRate: number;
  passAtK: boolean;
  flaky: boolean;
  medianMs: number | null;
  causes: Record<string, number>;
};

export const percent = (rate: number) => Math.round(rate * 100) + '%';

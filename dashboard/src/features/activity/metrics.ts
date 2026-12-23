export type Run = { created: string; kind: string; browser?: string; passed: boolean; cause?: string };

export function bucketByDay(runs: Pick<Run, 'created' | 'passed'>[]) {
  const days = new Map<string, { day: string; passed: number; failed: number }>();
  for (const run of runs) {
    const day = run.created.slice(0, 10);
    const bucket = days.get(day) ?? { day, passed: 0, failed: 0 };
    bucket[run.passed ? 'passed' : 'failed']++;
    days.set(day, bucket);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export function topCauses(runs: Pick<Run, 'passed' | 'cause'>[], n: number) {
  const counts = new Map<string, number>();
  for (const { passed, cause = 'unknown' } of runs) {
    if (!passed) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, Math.max(0, n));
}

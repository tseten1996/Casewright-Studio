import { Alert, AlertDescription } from '@/components/ui/alert';
import { ChartKey } from '@/components/ui/chart';
import { Skeleton } from '@/components/ui/skeleton';
import { Breakdown, Empty, mono, Section } from '@/features/activity/ActivityTab';
import { CausesChart, RunsChart } from '@/features/activity/charts';
import { bucketByDay, topCauses, type Run } from '@/features/activity/metrics';
import { percent } from '@/features/evals/metrics';
import { useActivity } from '@/features/activity/useActivity';

function Runs({ runs, passes }: { runs: Run[]; passes: number }) {
  const causes = topCauses(runs, 5);
  const groups = new Map<string, { kind: string; browser: string; passed: number; failed: number }>();
  for (const { kind, browser = 'Unspecified', passed } of runs) {
    const key = JSON.stringify([kind, browser]);
    const group = groups.get(key) ?? { kind, browser, passed: 0, failed: 0 };
    group[passed ? 'passed' : 'failed']++;
    groups.set(key, group);
  }
  return <div className="-mx-4 -mb-4 grid grid-cols-1 divide-y border-t lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
    <div className="p-4">
      <h3 className="text-sm font-medium">Daily runs (UTC)</h3>
      <div className="mt-1 mb-2 flex gap-4 text-xs">
        <ChartKey color="var(--chart-1)">Passed <span className={mono}>{passes}</span></ChartKey>
        <ChartKey color="var(--chart-5)">Failed <span className={mono}>{runs.length - passes}</span></ChartKey>
      </div>
      <RunsChart days={bucketByDay(runs)} />
    </div>
    <div className="p-4">
      <h3 className="mb-2 text-sm font-medium">Top failure causes</h3>
      {causes.length ? <CausesChart data={causes} /> : <Empty>No failures recorded.</Empty>}
    </div>
    <Breakdown title="Runs by kind and browser" headers={['Kind', 'Browser', 'Passed', 'Failed']}
      rows={[...groups.values()].map(group => [group.kind, group.browser, group.passed, group.failed])} />
  </div>;
}

export function RunsTab() {
  const data = useActivity();
  if (!data) return <Skeleton role="status" aria-label="Loading runs" className="h-64" />;
  if (data === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load runs.</AlertDescription></Alert>
  );
  const { runs } = data;
  const passes = runs.filter(run => run.passed).length;
  return <div className="border-b">
    <Section title="Runs" total={runs.length}
      answer={runs.length > 0 && `${passes} of ${runs.length} passed (${percent(passes / runs.length)})`}>
      {runs.length ? <Runs runs={runs} passes={passes} /> : <Empty>No runs recorded yet.</Empty>}
    </Section>
  </div>;
}

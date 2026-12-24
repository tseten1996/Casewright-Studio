import { useEffect, useState, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardTitle } from '@/components/ui/card';
import { ChartKey } from '@/components/ui/chart';
import { Skeleton } from '@/components/ui/skeleton';
import { getJson } from '@/lib/api';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CausesChart, ProofVerdictChart, RepairOutcomeChart, RunsChart } from './charts';
import { bucketByDay, topCauses, type Run } from './metrics';

type Activity = {
  runs: Run[];
  repairs: { total: number; groups: {
    kind: string; provider: string; accepted: boolean; decision: string | null; count: number;
  }[] };
  proofs: { total: number; byVerdict: Record<string, number>; recent: { created: string; verdict: string }[] };
};

const mono = 'font-mono tabular-nums';

function Section({ title, total, children }: { title: string; total: number; children: ReactNode }) {
  return <Card className="min-w-0 px-4">
    <div className="flex items-center gap-2">
      <CardTitle><h2>{title}</h2></CardTitle>
      <Badge variant="outline" className={mono}>{total}</Badge>
    </div>
    {children}
  </Card>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function Breakdown({ title, headers, rows }: { title: string; headers: string[]; rows: ReactNode[][] }) {
  return <Table aria-label={title}>
    <TableHeader><TableRow>
      {headers.map((header, j) => <TableHead key={header} className={typeof rows[0]?.[j] === 'number' ? 'text-right' : undefined}>{header}</TableHead>)}
    </TableRow></TableHeader>
    <TableBody>{rows.map((row, i) => <TableRow key={i}>
      {row.map((value, j) => <TableCell key={headers[j]} className={typeof value === 'number' ? `text-right ${mono}` : undefined}>{value}</TableCell>)}
    </TableRow>)}</TableBody>
  </Table>;
}

function Runs({ runs }: { runs: Run[] }) {
  const passes = runs.filter(run => run.passed).length;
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

function Repairs({ repairs }: { repairs: Activity['repairs'] }) {
  const counts = new Map<string, number>(['pending', 'added', 'discarded'].map(label => [label, 0] as const));
  for (const group of repairs.groups) {
    const label = group.decision ?? 'Unspecified';
    counts.set(label, (counts.get(label) ?? 0) + group.count);
  }
  return <>
    <h3 className="text-sm font-medium">Proposals by decision</h3>
    <RepairOutcomeChart data={[...counts].map(([label, count]) => ({ label, count }))} />
    <Breakdown title="Repair proposals" headers={['Kind', 'Provider', 'Accepted', 'Decision', 'Proposals']}
      rows={repairs.groups.map(group => [group.kind, group.provider, group.accepted ? 'Yes' : 'No',
        group.decision ?? 'Unspecified', group.count])} />
  </>;
}

function Proofs({ proofs }: { proofs: Activity['proofs'] }) {
  const verdicts = ['passed', 'failed', 'cancelled'].map(label => ({ label, count: proofs.byVerdict[label] ?? 0 }));
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm">Newest 10 bundles</span>
      {verdicts.map(({ label, count }) => <Badge key={label} variant="outline">{label} <span className={mono}>{count}</span></Badge>)}
    </div>
    <ProofVerdictChart data={verdicts} />
    <Breakdown title="Recent verdicts" headers={['Created', 'Verdict']}
      rows={proofs.recent.map(row => [
        <time className={mono} dateTime={row.created}>{new Date(row.created).toLocaleString()}</time>, row.verdict])} />
  </>;
}

export function ActivityTab() {
  const [data, setData] = useState<Activity | 'error' | null>(null);
  useEffect(() => {
    let active = true;
    getJson('/api/dashboard/activity').then(result => {
      if (active) setData(result as Activity);
    }).catch(() => { if (active) setData('error'); });
    return () => { active = false; };
  }, []);

  if (!data) return <Skeleton role="status" aria-label="Loading activity" className="h-64" />;
  if (data === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load activity.</AlertDescription></Alert>
  );
  const { runs, repairs, proofs } = data;
  return <div className="grid grid-cols-1 gap-4">
    <Section title="Runs" total={runs.length}>
      {runs.length ? <Runs runs={runs} /> : <Empty>No runs recorded yet.</Empty>}
    </Section>
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Section title="Agent Repairs" total={repairs.total}>
        {repairs.total ? <Repairs repairs={repairs} /> : <Empty>No repair proposals yet.</Empty>}
      </Section>
      <Section title="Proof Packs" total={proofs.total}>
        {proofs.total ? <Proofs proofs={proofs} /> : <Empty>No retained Proof Packs.</Empty>}
      </Section>
    </div>
  </div>;
}

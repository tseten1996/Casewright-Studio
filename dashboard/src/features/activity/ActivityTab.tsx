import { useEffect, useState, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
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

function Section({ title, total, children }: { title: string; total: number; children: ReactNode }) {
  return <Card className="min-w-0 px-5">
    <div className="flex items-center gap-2">
      <h2 className="text-lg font-semibold">{title}</h2>
      <Badge variant="secondary">{total}</Badge>
    </div>
    {children}
  </Card>;
}

function Breakdown({ title, headers, rows }: { title: string; headers: string[]; rows: (string | number)[][] }) {
  return <Table aria-label={title}>
    <TableHeader><TableRow>
      {headers.map(header => <TableHead key={header}>{header}</TableHead>)}
    </TableRow></TableHeader>
    <TableBody>{rows.map((row, i) => <TableRow key={i}>
      {row.map((value, j) => <TableCell key={headers[j]}>{value}</TableCell>)}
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
  return <>
    <div className="grid gap-5 md:grid-cols-2">
      <div className="min-w-0">
        <h3 className="text-sm font-medium">Daily runs (UTC)</h3>
        <div className="flex gap-3 text-sm">
          <span className="flex items-center gap-1"><span aria-hidden className="size-2 rounded-sm bg-(--chart-1)" />Passed {passes}</span>
          <span className="flex items-center gap-1"><span aria-hidden className="size-2 rounded-sm bg-(--chart-2)" />Failed {runs.length - passes}</span>
        </div>
        <RunsChart days={bucketByDay(runs)} />
      </div>
      <div className="min-w-0">
        <h3 className="text-sm font-medium">Top failure causes</h3>
        {causes.length ? <CausesChart data={causes} /> : <p>No failures recorded.</p>}
      </div>
    </div>
    <Breakdown title="Runs by kind and browser" headers={['Kind', 'Browser', 'Passed', 'Failed']}
      rows={[...groups.values()].map(group => [group.kind, group.browser, group.passed, group.failed])} />
  </>;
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
      {verdicts.map(({ label, count }) => <Badge key={label} variant="outline">{label} {count}</Badge>)}
    </div>
    <ProofVerdictChart data={verdicts} />
    <Breakdown title="Recent verdicts" headers={['Created', 'Verdict']}
      rows={proofs.recent.map(row => [new Date(row.created).toLocaleString(), row.verdict])} />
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

  if (!data) return <p role="status">Loading activity…</p>;
  if (data === 'error') return <Alert variant="destructive">Could not load activity.</Alert>;
  const { runs, repairs, proofs } = data;
  return <div className="grid gap-5">
    <Section title="Runs" total={runs.length}>
      {runs.length ? <Runs runs={runs} /> : <p>No runs recorded yet.</p>}
    </Section>
    <Section title="Agent Repairs" total={repairs.total}>
      {repairs.total ? <Repairs repairs={repairs} /> : <p>No repair proposals yet.</p>}
    </Section>
    <Section title="Proof Packs" total={proofs.total}>
      {proofs.total ? <Proofs proofs={proofs} /> : <p>No retained Proof Packs.</p>}
    </Section>
  </div>;
}

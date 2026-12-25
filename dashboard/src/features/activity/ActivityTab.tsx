import type { ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ProofVerdictChart, RepairOutcomeChart } from './charts';
import { useActivity, type Activity } from './useActivity';

export const mono = 'font-mono tabular-nums';

/** A titled panel. The answer states the main reading before any chart or table. */
export function Section({ title, total, answer, children }: {
  title: string; total: number; answer?: ReactNode; children: ReactNode;
}) {
  return <Card className="min-w-0 px-4">
    <div className="flex items-center gap-2">
      <CardTitle><h2>{title}</h2></CardTitle>
      <Badge variant="outline" className={mono}>{total}</Badge>
    </div>
    {answer && <p className="text-lg leading-snug font-medium">{answer}</p>}
    {children}
  </Card>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

export function Breakdown({ title, headers, rows }: { title: string; headers: string[]; rows: ReactNode[][] }) {
  return <Table aria-label={title}>
    <TableHeader><TableRow>
      {headers.map((header, j) => <TableHead key={header} className={typeof rows[0]?.[j] === 'number' ? 'text-right' : undefined}>{header}</TableHead>)}
    </TableRow></TableHeader>
    <TableBody>{rows.map((row, i) => <TableRow key={i}>
      {row.map((value, j) => <TableCell key={headers[j]} className={typeof value === 'number' ? `text-right ${mono}` : undefined}>{value}</TableCell>)}
    </TableRow>)}</TableBody>
  </Table>;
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
    {/* Tables reach the panel edges, so their cells line up with the panel's own text. */}
    <div className="-mx-4">
      <Breakdown title="Repair proposals" headers={['Kind', 'Provider', 'Accepted', 'Decision', 'Proposals']}
        rows={repairs.groups.map(group => [group.kind, group.provider, group.accepted ? 'Yes' : 'No',
          group.decision ?? 'Unspecified', group.count])} />
    </div>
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
    <div className="-mx-4">
      <Breakdown title="Recent verdicts" headers={['Created', 'Verdict']}
        rows={proofs.recent.map(row => [
          <time className={mono} dateTime={row.created}>{new Date(row.created).toLocaleString()}</time>, row.verdict])} />
    </div>
  </>;
}

export function ActivityTab() {
  const data = useActivity();
  if (!data) return <Skeleton role="status" aria-label="Loading activity" className="h-64" />;
  if (data === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load activity.</AlertDescription></Alert>
  );
  const { repairs, proofs } = data;
  const pending = repairs.groups.reduce((sum, group) => group.decision === 'pending' ? sum + group.count : sum, 0);
  return <div className="grid grid-cols-1 divide-y border-b border-glass-line lg:grid-cols-2 lg:divide-x lg:divide-y-0">
    <Section title="Agent Repairs" total={repairs.total}
      answer={repairs.total > 0 && `${pending} of ${repairs.total} awaiting a decision`}>
      {repairs.total ? <Repairs repairs={repairs} /> : <Empty>No repair proposals yet.</Empty>}
    </Section>
    <Section title="Proof Packs" total={proofs.total}
      answer={proofs.total > 0 && `${proofs.byVerdict.passed ?? 0} of ${proofs.total} passed`}>
      {proofs.total ? <Proofs proofs={proofs} /> : <Empty>No retained Proof Packs.</Empty>}
    </Section>
  </div>;
}

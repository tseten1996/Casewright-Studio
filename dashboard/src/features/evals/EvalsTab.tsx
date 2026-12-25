import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { getJson } from '@/lib/api';
import { HealthBanner } from './HealthBanner';
import { PassRateChart, FlakinessChart, CausesChart } from './charts';
import { Card, CardTitle, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { groupByPlan, passAtKRate, percent, type Evaluation } from './metrics';

export function EvalsTab() {
  const [plan, setPlan] = useState('');
  const [rows, setRows] = useState<Evaluation[] | 'error' | null>(null);
  useEffect(() => {
    let active = true;
    getJson('/api/dashboard/evals').then(data => {
      const { evals } = data as { evals: Evaluation[] };
      if (active) setRows(Array.isArray(evals) ? evals.slice().reverse() : 'error');
    }).catch(() => { if (active) setRows('error'); });
    return () => { active = false; };
  }, []);

  if (!rows) return <Skeleton role="status" aria-label="Loading evaluations" className="h-64" />;
  if (rows === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load evaluations.</AlertDescription></Alert>
  );
  if (!rows.length) return (
    <Alert role="status"><AlertDescription>No evaluations recorded yet. Run Evaluate in Studio.</AlertDescription></Alert>
  );
  const plans = groupByPlan(rows);
  const selected = plans.get(plan) ?? rows;
  const times = selected.flatMap(row => row.medianMs ?? []).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
  const summaries = {
    Evaluations: selected.length,
    'Pass@k': percent(passAtKRate(selected)),
    'Flaky rate': percent(selected.filter(row => row.flaky).length / selected.length),
    'Median duration': times.length ? median + ' ms' : '—',
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b bg-card px-4 py-3">
        <HealthBanner rows={selected} />
        <label className="flex max-w-full items-center gap-3 text-xs font-medium text-muted-foreground">
          Plan
          <select className="min-w-0 rounded-md border border-input bg-(--deep) px-3 py-1.5 text-base font-normal text-foreground sm:text-sm" value={plan} onChange={e => setPlan(e.target.value)}>
            <option value="">All plans</option>
            {[...plans].map(([digest, group]) => (
              <option key={digest} value={digest}>{group.find(row => row.label)?.label ?? 'Plan'} · {digest.slice(0, 10)}</option>
            ))}
          </select>
        </label>
      </div>
      {/* The 1px gaps show the border color as dividers in either column count. */}
      <Card className="grid grid-cols-2 gap-px border-b bg-border py-0 sm:grid-cols-4">
        {Object.entries(summaries).map(([name, value]) => (
          <div key={name} className="grid gap-1 bg-card py-2">
            <CardTitle className="px-4 text-xs text-muted-foreground">{name}</CardTitle>
            <CardContent className="font-mono text-xl leading-tight font-medium tabular-nums">{value}</CardContent>
          </div>
        ))}
      </Card>
      <div className="grid grid-cols-1 gap-px border-b bg-border lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
        <PassRateChart rows={selected} />
        <FlakinessChart rows={selected} />
        <CausesChart rows={selected} />
      </div>
    </>
  );
}

import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { getJson } from '@/lib/api';
import { EvalTracker } from './EvalTracker';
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
  const planName = (digest: string) =>
    `${plans.get(digest)?.find(row => row.label)?.label ?? 'Plan'} · ${digest.slice(0, 10)}`;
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
      <HealthBanner rows={selected}>
        <label className="flex max-w-full items-center gap-3 text-xs font-medium text-muted-foreground">
          Plan
          <select className="min-h-10 min-w-0 rounded-md border border-input bg-(--deep) px-3 py-1 text-base font-normal text-foreground pointer-coarse:min-h-11 sm:not-pointer-coarse:text-sm" value={plan} onChange={e => setPlan(e.target.value)}>
            <option value="">All plans</option>
            {[...plans.keys()].map(digest => <option key={digest} value={digest}>{planName(digest)}</option>)}
          </select>
        </label>
      </HealthBanner>
      <Card className="grid grid-cols-2 gap-0 border-b py-0 sm:grid-cols-4">
        {Object.entries(summaries).map(([name, value]) => (
          <div key={name} className="grid gap-1 border-glass-line py-2 max-sm:odd:border-r max-sm:nth-[-n+2]:border-b sm:not-last:border-r">
            <CardTitle className="px-4 text-xs text-muted-foreground">{name}</CardTitle>
            <CardContent className="font-mono text-xl leading-tight font-medium tabular-nums">{value}</CardContent>
          </div>
        ))}
      </Card>
      {/* A new selection starts again from its latest evaluation. */}
      <EvalTracker key={plan} rows={selected} planName={planName} />
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
        <PassRateChart rows={selected} />
        <FlakinessChart rows={selected} />
        <CausesChart rows={selected} />
      </div>
    </>
  );
}

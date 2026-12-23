import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { getJson } from '@/lib/api';
import { PassRateChart, FlakinessChart, CausesChart } from './charts';
import { Card, CardTitle, CardContent } from '@/components/ui/card';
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

  if (!rows) return <p role="status">Loading evaluations…</p>;
  if (rows === 'error') return <Alert variant="destructive">Could not load evaluations.</Alert>;
  if (!rows.length) return (
    <Alert><AlertDescription>No evaluations recorded yet. Run Evaluate in Studio.</AlertDescription></Alert>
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
    <div className="grid gap-5">
      <label className="flex items-center gap-3 text-sm font-medium">
        Plan
        <select className="min-w-0 rounded-md border bg-card p-2" value={plan} onChange={e => setPlan(e.target.value)}>
          <option value="">All plans</option>
          {[...plans].map(([digest, group]) => (
            <option key={digest} value={digest}>{group.find(row => row.label)?.label ?? 'Plan'} · {digest.slice(0, 10)}</option>
          ))}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {Object.entries(summaries).map(([name, value]) => (
          <Card key={name} className="gap-2">
            <CardTitle className="px-6 text-sm text-muted-foreground">{name}</CardTitle>
            <CardContent className="text-2xl font-semibold tabular-nums">{value}</CardContent>
          </Card>
        ))}
      </div>
      <PassRateChart rows={selected} />
      <FlakinessChart rows={selected} />
      <CausesChart rows={selected} />
    </div>
  );
}

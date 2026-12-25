import { CircleCheck, CircleX, TriangleAlert } from 'lucide-react';
import { evalHealth, percent, type Evaluation } from './metrics';

const outcomes = {
  passed: { Icon: CircleCheck, color: 'text-(--chart-1)', verdict: 'All evaluations met pass@k' },
  flaky: { Icon: TriangleAlert, color: 'text-(--chart-2)', verdict: 'All evaluations met pass@k, with flaky results' },
  missed: { Icon: CircleX, color: 'text-(--chart-5)', verdict: 'Some evaluations missed pass@k' },
};

export function HealthBanner({ rows }: { rows: Evaluation[] }) {
  const health = evalHealth(rows);
  if (!health) return null;
  const { status, met, flaky, total, topCause } = health;
  const { Icon, color, verdict } = outcomes[status];
  return (
    <div role="status" aria-label="Evaluation health" className="flex min-w-0 items-start gap-3">
      <Icon size={20} aria-hidden className={`mt-0.5 shrink-0 ${color}`} />
      <div className="min-w-0">
        <h2 className="text-lg leading-snug font-medium">{met ? verdict : 'No evaluation met pass@k'}</h2>
        <p className="text-sm wrap-anywhere text-muted-foreground">
          {met} of {total} met pass@k ({percent(met / total)}). {flaky} {flaky === 1 ? 'was' : 'were'} flaky.{' '}
          {topCause
            ? <>Most frequent failure cause: <strong className="font-medium text-foreground">{topCause.cause}</strong>, {topCause.count} failed {topCause.count === 1 ? 'attempt' : 'attempts'}.</>
            : 'No failure causes recorded.'}
        </p>
      </div>
    </div>
  );
}

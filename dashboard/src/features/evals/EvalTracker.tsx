import { useId, useState, type KeyboardEvent } from 'react';
import { Card, CardTitle } from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { outcome, outcomeColors, percent, type Evaluation } from './metrics';

const limit = 60;
// The shape repeats the outcome without color: full height, split or short.
const outcomes = {
  pass: { label: 'Passed', marks: ['flex-1'] },
  flaky: { label: 'Flaky', marks: ['flex-1', 'flex-1'] },
  fail: { label: 'Failed', marks: ['h-2.5'] },
};

type Props = { rows: Evaluation[]; planName: (digest: string) => string };

function Segment({ row, plan, tabIndex, onFocus }: { row: Evaluation; plan: string; tabIndex: number; onFocus: () => void }) {
  const result = outcome(row);
  const { label, marks } = outcomes[result];
  const created = new Date(row.created).toLocaleString();
  const rate = `${percent(row.passRate)}, k = ${row.k}`;
  return (
    <Tooltip>
      {/* The name already gives the tooltip details, so do not also announce them as a description. */}
      <TooltipTrigger asChild aria-describedby={undefined}>
        <span role="img" aria-label={`${label}, ${created}, ${plan}, pass rate ${rate}`} tabIndex={tabIndex} onFocus={onFocus}
          className="flex min-w-0 max-w-3 flex-1 flex-col justify-end gap-1 focus-visible:z-10">
          {marks.map((size, i) => <span key={i} className={size} style={{ backgroundColor: outcomeColors[result] }} />)}
        </span>
      </TooltipTrigger>
      <TooltipContent sideOffset={6} collisionPadding={8} className="max-w-64 wrap-anywhere">
        <p className="font-medium">{label}</p>
        <p>{plan}</p>
        <p className="font-mono tabular-nums">{created}</p>
        <p className="font-mono tabular-nums">Pass rate {rate}</p>
      </TooltipContent>
    </Tooltip>
  );
}

/** One segment per recent evaluation, oldest first, with a single Tab stop. */
export function EvalTracker({ rows, planName }: Props) {
  const summaryId = useId();
  const latest = rows.slice(-limit);
  const [active, setActive] = useState(latest.length - 1);
  const count = (result: keyof typeof outcomes) => latest.filter(row => outcome(row) === result).length;

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const last = latest.length - 1;
    const target = {
      ArrowLeft: Math.max(0, active - 1), ArrowRight: Math.min(last, active + 1), Home: 0, End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    (event.currentTarget.children[target] as HTMLElement).focus();
  }

  return (
    <Card className="gap-2 border-b px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <CardTitle><h2>Recent evaluations</h2></CardTitle>
        <p id={summaryId} className="text-sm text-muted-foreground tabular-nums">
          {`Latest ${latest.length} of ${rows.length}: ${count('pass')} passed, ${count('flaky')} flaky, ${count('fail')} failed`}
        </p>
      </div>
      <TooltipProvider>
        <div role="group" aria-labelledby={summaryId} onKeyDown={moveFocus} className="flex h-8 gap-px sm:gap-0.5">
          {latest.map((row, i) => (
            <Segment key={i} row={row} plan={planName(row.planDigest)} tabIndex={i === active ? 0 : -1} onFocus={() => setActive(i)} />
          ))}
        </div>
      </TooltipProvider>
    </Card>
  );
}

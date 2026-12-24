import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, Rectangle, XAxis, YAxis, type BarShapeProps } from 'recharts';
import { ChartContainer, ChartKey, ChartTooltip, numericTick } from '@/components/ui/chart';
import { Card, CardTitle } from '@/components/ui/card';
import { percent, rollingFlakyRate, type Evaluation } from './metrics';

const windowSize = 10;
const causes = ['target not unique', 'target not found', 'assertion did not match', 'timed out', 'blocked network request', 'unknown'];
const causeColors = [...[1, 2, 3, 4, 5].map(step => `var(--chart-cause-${step})`), 'var(--color-muted-foreground)'];
const passed = 'var(--chart-1)';
const flaky = 'var(--chart-2)';
const failed = 'var(--chart-5)';
const date = (value: string) => new Date(value).toLocaleString();
const chartClass = 'h-40 w-full aspect-auto';
const panelClass = 'min-w-0 rounded-none border-0 px-4';
type Props = { rows: Evaluation[] };

function shortDate(rows: Props['rows']) {
  const dates = rows.map(row => new Date(row.created));
  const oneDay = dates.every(day => day.toDateString() === dates[0].toDateString());
  return (value: string) => oneDay
    ? new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function Axes({ rows, counts = false }: Props & { counts?: boolean }) {
  const axis = { axisLine: false, tickLine: false, tickMargin: 8, tick: numericTick };
  return <>
    <CartesianGrid vertical={false} />
    <XAxis dataKey="created" tickFormatter={shortDate(rows)} minTickGap={32}
      padding={{ left: 28, right: 28 }} {...axis} />
    {counts ? <YAxis allowDecimals={false} width={44} {...axis} /> :
      <YAxis domain={[0, 1]} tickFormatter={percent} width={44} {...axis} />}
    <ChartTooltip labelFormatter={value => date(String(value))}
      formatter={value => counts ? String(value) : percent(Number(value))} />
  </>;
}

export function PassRateChart({ rows }: Props) {
  return (
    <Card className={`${panelClass} lg:row-span-2`}>
      <CardTitle><h2>Pass rate</h2></CardTitle>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <ChartKey color={passed}>Pass@k without failures</ChartKey>
        <ChartKey color={flaky}>Flaky</ChartKey>
        <ChartKey color={failed}>No passes</ChartKey>
      </div>
      <ChartContainer config={{}} className={`${chartClass} lg:h-auto lg:flex-1`} aria-label="Pass rate">
        <LineChart data={rows}>
          <Axes rows={rows} />
          <Line dataKey="passRate" name="Pass rate" stroke="var(--color-input)" strokeWidth={2} isAnimationActive={false}
            dot={({ cx, cy, payload, index }) => (
              <circle key={index} cx={cx} cy={cy} r={4} role="img"
                aria-label={`Pass@${payload.k} ${payload.passAtK ? 'met' : 'missed'}, ${percent(payload.passRate)} passed${payload.flaky ? ', flaky' : ''}`}
                fill={payload.flaky ? flaky : payload.passAtK ? passed : failed} />
            )} />
        </LineChart>
      </ChartContainer>
    </Card>
  );
}

export function FlakinessChart({ rows }: Props) {
  const rates = rollingFlakyRate(rows, windowSize);
  const title = `Flaky rate · trailing ${windowSize} evaluations`;
  return (
    <Card className={panelClass}>
      <CardTitle><h2>{title}</h2></CardTitle>
      <ChartContainer config={{}} className={chartClass} aria-label={title}>
        <AreaChart data={rows.map((row, i) => ({ created: row.created, rate: rates[i] }))}>
          <Axes rows={rows} />
          <Area dataKey="rate" name="Flaky rate" stroke={flaky} fill={flaky}
            fillOpacity={0.15} dot={{ r: 3 }} isAnimationActive={false} />
        </AreaChart>
      </ChartContainer>
    </Card>
  );
}

// Trim 1px so the panel separates neighbours. A stroke would cover narrow bars.
function CauseSegment(props: BarShapeProps) {
  return <Rectangle {...props} y={props.y + 1} height={Math.max(0, props.height - 1)} />;
}

export function CausesChart({ rows }: Props) {
  return (
    <Card className={panelClass}>
      <CardTitle><h2>Failure causes</h2></CardTitle>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {causes.map((cause, i) => (
          <ChartKey key={cause} color={causeColors[i]}>
            {cause} <span className="font-mono tabular-nums">{rows.reduce((sum, row) => sum + (row.causes[cause] ?? 0), 0)}</span>
          </ChartKey>
        ))}
      </div>
      <ChartContainer config={{}} className={chartClass} aria-label="Failure causes">
        <BarChart data={rows}>
          <Axes rows={rows} counts />
          {causes.map((cause, i) => (
            <Bar key={cause} stackId="failures" dataKey={'causes.' + cause} name={cause}
              fill={causeColors[i]} shape={CauseSegment} maxBarSize={48} isAnimationActive={false} />
          ))}
        </BarChart>
      </ChartContainer>
    </Card>
  );
}

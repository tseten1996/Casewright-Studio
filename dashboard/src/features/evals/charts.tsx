import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';
import { ChartContainer, ChartTooltip } from '@/components/ui/chart';
import { Card, CardTitle } from '@/components/ui/card';
import { percent, rollingFlakyRate, type Evaluation } from './metrics';

const windowSize = 10;
const causes = ['target not unique', 'target not found', 'assertion did not match', 'timed out', 'blocked network request', 'unknown'];
const colors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--muted-foreground)'];
const date = (value: string) => new Date(value).toLocaleString();
const chartClass = 'h-56 w-full aspect-auto';
type Props = { rows: Evaluation[] };

function Axes({ counts = false }) {
  return <>
    <CartesianGrid vertical={false} />
    <XAxis dataKey="created" tickFormatter={date} minTickGap={32} />
    {counts ? <YAxis allowDecimals={false} width={44} /> :
      <YAxis domain={[0, 1]} tickFormatter={percent} width={44} />}
    <ChartTooltip labelFormatter={value => date(String(value))} isAnimationActive={false}
      formatter={value => counts ? String(value) : percent(Number(value))} />
  </>;
}

export function PassRateChart({ rows }: Props) {
  return (
    <Card className="min-w-0 px-4">
      <CardTitle>Pass rate</CardTitle>
      <div className="flex flex-wrap gap-4 text-sm">
        {['Pass@k without failures', 'Flaky', 'No passes'].map((label, i) =>
          <span key={label} style={{ color: colors[i * 2] }}>● {label}</span>)}
      </div>
      <ChartContainer config={{}} className={chartClass}>
        <LineChart data={rows}>
          <Axes />
          <Line dataKey="passRate" name="Pass rate" stroke={colors[1]} strokeWidth={2} isAnimationActive={false}
            dot={({ cx, cy, payload, index }) => (
              <circle key={index} cx={cx} cy={cy} r={4} role="img"
                aria-label={`Pass@${payload.k} ${payload.passAtK ? 'met' : 'missed'}, ${percent(payload.passRate)} passed${payload.flaky ? ', flaky' : ''}`}
                fill={payload.flaky ? colors[2] : payload.passAtK ? colors[0] : colors[4]} />
            )} />
        </LineChart>
      </ChartContainer>
    </Card>
  );
}

export function FlakinessChart({ rows }: Props) {
  const rates = rollingFlakyRate(rows, windowSize);
  return (
    <Card className="min-w-0 px-4">
      <CardTitle>Flaky rate · trailing {windowSize} evaluations</CardTitle>
      <ChartContainer config={{}} className={chartClass}>
        <AreaChart data={rows.map((row, i) => ({ created: row.created, rate: rates[i] }))}>
          <Axes />
          <Area dataKey="rate" name="Flaky rate" stroke={colors[2]} fill={colors[2]}
            fillOpacity={0.15} dot={{ r: 3 }} isAnimationActive={false} />
        </AreaChart>
      </ChartContainer>
    </Card>
  );
}

export function CausesChart({ rows }: Props) {
  return (
    <Card className="min-w-0 px-4">
      <CardTitle>Failure causes</CardTitle>
      <div className="flex flex-wrap gap-x-4 text-sm">
        {causes.map((cause, i) => <span key={cause} style={{ color: colors[i] }}>■ {cause}</span>)}
      </div>
      <ChartContainer config={{}} className={chartClass}>
        <BarChart data={rows}>
          <Axes counts />
          {causes.map((cause, i) => (
            <Bar key={cause} stackId="failures" dataKey={'causes.' + cause} name={cause}
              fill={colors[i]} maxBarSize={48} isAnimationActive={false} />
          ))}
        </BarChart>
      </ChartContainer>
    </Card>
  );
}

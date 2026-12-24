import { Bar, BarChart, CartesianGrid, Rectangle, XAxis, YAxis, type BarShapeProps } from 'recharts';
import { ChartContainer, ChartTooltip, numericTick } from '@/components/ui/chart';
import type { bucketByDay } from './metrics';

type Counts = { label: string; count: number; fill?: string }[];
type Days = ReturnType<typeof bucketByDay>;
const axis = { axisLine: false, tickLine: false, tickMargin: 8 };
const numericAxis = { ...axis, tick: numericTick };
const passed = 'var(--chart-1)';
const failed = 'var(--chart-5)';
const shortDay = (day: string) =>
  new Date(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Trim only the shared edge: a stroke around each bar would cover narrow ones.
function FailedSegment(props: BarShapeProps) {
  const gap = props.payload.passed ? 2 : 0;
  return <Rectangle {...props} height={Math.max(0, props.height - gap)} />;
}

export function RunsChart({ days }: { days: Days }) {
  // Keep small counts visible, including the 2px gap above passed runs.
  const segment = (key: 'passed' | 'failed') => ({
    dataKey: key, stackId: 'runs', maxBarSize: 48, isAnimationActive: false,
    minPointSize: (_: unknown, index: number) => days[index]?.[key] ? 4 : 0,
  });
  return <ChartContainer config={{}} className="h-44 w-full aspect-auto" aria-label="Daily runs in UTC">
    <BarChart data={days}>
      <CartesianGrid vertical={false} />
      <XAxis dataKey="day" tickFormatter={shortDay} minTickGap={24} padding={{ right: 20 }} {...numericAxis} />
      <YAxis allowDecimals={false} width={36} {...numericAxis} />
      <ChartTooltip />
      <Bar {...segment('passed')} fill={passed} />
      <Bar {...segment('failed')} fill={failed} shape={FailedSegment} />
    </BarChart>
  </ChartContainer>;
}

function CountsChart({ data, title, color, horizontal = false }: {
  data: Counts; title: string; color?: string; horizontal?: boolean;
}) {
  const height = horizontal ? 'h-52' : 'h-32';
  return <ChartContainer config={{}} className={`${height} w-full aspect-auto`} aria-label={title}>
    <BarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'}>
      <CartesianGrid horizontal={!horizontal} vertical={horizontal} />
      {horizontal ? <XAxis type="number" allowDecimals={false} {...numericAxis} /> : <XAxis dataKey="label" {...axis} />}
      {horizontal ? <YAxis type="category" dataKey="label" width={120} interval={0} {...axis} />
        : <YAxis allowDecimals={false} tickCount={3} width={36} {...numericAxis} />}
      <ChartTooltip />
      <Bar dataKey="count" maxBarSize={horizontal ? 24 : 48} fill={color} isAnimationActive={false} />
    </BarChart>
  </ChartContainer>;
}

export function CausesChart({ data }: { data: Counts }) {
  return <CountsChart data={data} title="Top failure causes" color={failed} horizontal />;
}

export function RepairOutcomeChart({ data }: { data: Counts }) {
  // Amber marks decisions, because a person makes them.
  return <CountsChart data={data} title="Proposals by decision" color="var(--color-primary)" />;
}

const verdictColors: Record<string, string> = { passed, failed, cancelled: 'var(--color-muted-foreground)' };

export function ProofVerdictChart({ data }: { data: Counts }) {
  return <CountsChart data={data.map(row => ({ ...row, fill: verdictColors[row.label] }))} title="Retained verdicts" />;
}

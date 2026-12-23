import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { ChartContainer, ChartTooltip } from '@/components/ui/chart';
import type { bucketByDay } from './metrics';

type Counts = { label: string; count: number }[];
const size = 'h-52 w-full aspect-auto';

export function RunsChart({ days }: { days: ReturnType<typeof bucketByDay> }) {
  return <ChartContainer config={{}} className={size} aria-label="Daily runs in UTC">
    <BarChart data={days}>
      <CartesianGrid vertical={false} />
      <XAxis dataKey="day" minTickGap={24} />
      <YAxis allowDecimals={false} width={36} />
      <ChartTooltip isAnimationActive={false} />
      <Bar dataKey="passed" stackId="runs" fill="var(--chart-1)" maxBarSize={48} isAnimationActive={false} />
      <Bar dataKey="failed" stackId="runs" fill="var(--chart-2)" maxBarSize={48} isAnimationActive={false} />
    </BarChart>
  </ChartContainer>;
}

function CountsChart({ data, title, horizontal = false }: { data: Counts; title: string; horizontal?: boolean }) {
  return <ChartContainer config={{}} className={size} aria-label={title}>
    <BarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'}>
      <CartesianGrid horizontal={!horizontal} vertical={horizontal} />
      {horizontal ? <XAxis type="number" allowDecimals={false} /> : <XAxis dataKey="label" />}
      {horizontal ? <YAxis type="category" dataKey="label" width={120} interval={0} />
        : <YAxis allowDecimals={false} width={36} />}
      <ChartTooltip isAnimationActive={false} />
      <Bar dataKey="count" maxBarSize={48} fill="var(--chart-1)" isAnimationActive={false} />
    </BarChart>
  </ChartContainer>;
}

export function CausesChart({ data }: { data: Counts }) {
  return <CountsChart data={data} title="Top failure causes" horizontal />;
}

export function RepairOutcomeChart({ data }: { data: Counts }) {
  return <CountsChart data={data} title="Proposals by decision" />;
}

export function ProofVerdictChart({ data }: { data: Counts }) {
  return <CountsChart data={data} title="Retained verdicts" />;
}

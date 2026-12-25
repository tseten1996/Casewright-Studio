"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import * as RechartsPrimitive from "recharts"

const INITIAL_DIMENSION = { width: 320, height: 200 } as const

function ChartContainer({
  id,
  className,
  children,
  initialDimension = INITIAL_DIMENSION,
  ...props
}: React.ComponentProps<"div"> & {
  children: React.ComponentProps<
    typeof RechartsPrimitive.ResponsiveContainer
  >["children"]
  initialDimension?: {
    width: number
    height: number
  }
}) {
  const uniqueId = React.useId()
  const chartId = `chart-${id ?? uniqueId.replace(/:/g, "")}`

  return (
    <div
      data-slot="chart"
      role="group"
      data-chart={chartId}
      // Recharts sets the tick fill inline, so the override must be important.
      className={cn(
        "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick-value]:fill-muted-foreground! [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector]:outline-hidden [&_.recharts-sector[stroke='#fff']]:stroke-transparent",
        className
      )}
      {...props}
    >
      <RechartsPrimitive.ResponsiveContainer
        initialDimension={initialDimension}
      >
        {children}
      </RechartsPrimitive.ResponsiveContainer>
    </div>
  )
}

// Recharts sets its white tooltip background inline. Clearing it lets the glass class apply.
function ChartTooltip(props: React.ComponentProps<typeof RechartsPrimitive.Tooltip>) {
  return (
    <RechartsPrimitive.Tooltip
      isAnimationActive={false}
      wrapperClassName="glass-strong"
      contentStyle={{
        backgroundColor: undefined,
        borderColor: "var(--color-input)",
        borderRadius: "var(--radius-md)",
        fontVariantNumeric: "tabular-nums",
        // Wrap long names inside the narrowest chart so the page never widens.
        maxWidth: "min(16rem, 70vw)",
        whiteSpace: "normal",
        overflowWrap: "anywhere",
      }}
      itemStyle={{ color: "var(--color-popover-foreground)" }}
      labelStyle={{ color: "var(--color-muted-foreground)" }}
      {...props}
    />
  )
}

/** Axis tick props for numbers and dates. Category ticks keep the reading font. */
const numericTick = { className: "font-mono tabular-nums" }

function ChartKey({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color }} />
      {children}
    </span>
  )
}

export {
  ChartContainer,
  ChartTooltip,
  ChartKey,
  numericTick,
}

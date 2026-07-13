'use client'

import { useState } from 'react'

import { ChartFrame } from './ChartFrame'
import { MARK, SERIES_VAR, arcPath, resolveFormat, type Formatter } from './primitives'

export type Slice = { key: string; label: string; value: number; slot?: number }

type Props = {
  title: string
  subtitle?: string
  slices: Slice[]
  /** The hero number in the middle. A donut's hole is the best real estate on
   *  the chart — leaving it empty wastes it. */
  centerLabel?: string
  centerValue?: string
  format?: Formatter
  height?: number
  action?: React.ReactNode
  footnote?: React.ReactNode
}

/**
 * A donut is only honest for parts-of-ONE-whole with FEW parts. Past ~6 slices,
 * arcs stop being comparable and a horizontal bar chart is strictly better —
 * so we fold the tail into "Other" rather than drawing 11 slivers.
 */
export function DonutChart({
  title,
  subtitle,
  slices,
  centerLabel,
  centerValue,
  format = 'number',
  height = 260,
  action,
  footnote,
}: Props) {
  const [hover, setHover] = useState<string | null>(null)
  const fmt = resolveFormat(format)

  const MAX = 6
  const sorted = [...slices].sort((a, b) => b.value - a.value)
  const head = sorted.slice(0, MAX)
  const tail = sorted.slice(MAX)
  // >= 1, not > 1. With `> 1`, exactly SEVEN slices renders seven arcs — and with
  // eleven member statuses in the schema, seven-with-a-balance is an ordinary
  // month, not a freak one. Past ~6 slices arcs stop being comparable, which is
  // the whole reason the cap exists.
  const data =
    tail.length >= 1
      ? [
          ...head,
          {
            key: '__other',
            label: `Other (${tail.length})`,
            value: tail.reduce((a, s) => a + s.value, 0),
            slot: 8,
          },
        ]
      : sorted

  const total = data.reduce((a, s) => a + s.value, 0) || 1

  const size = height
  const cx = size / 2
  const cy = size / 2
  const rOuter = size / 2 - 10
  const rInner = rOuter * 0.64

  // 2px surface gap between touching arcs — the gap separates them, not a stroke
  const gapAngle = 0.014

  // A pure scan, not a `let` mutated inside .map(). Mutating a closed-over
  // variable during render is exactly what React's compiler flags: the map may
  // be re-entered, and the running angle would carry over. Deriving the cumulative
  // offsets first makes each arc a function of its index alone.
  const offsets = data.reduce<number[]>(
    (acc, s) => [...acc, acc[acc.length - 1] + (s.value / total) * Math.PI * 2],
    [-Math.PI / 2],
  )

  const arcs = data.map((s, i) => {
    const frac = s.value / total
    const start = offsets[i]
    const end = offsets[i + 1]
    const a0 = start + gapAngle / 2
    const a1 = end - gapAngle / 2
    return { ...s, a0: Math.min(a0, a1), a1, frac, slot: s.slot ?? i + 1 }
  })

  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      series={data.map((s, i) => ({
        key: s.key,
        label: s.label,
        slot: s.slot ?? i + 1,
        data: [{ x: s.label, y: s.value }],
      }))}
      action={action}
      format={format}
      footnote={footnote}
    >
      <div className="flex flex-wrap items-center justify-center gap-8">
        <svg
          width={size}
          height={size}
          role="img"
          aria-label={`${title}. ${subtitle ?? ''}`}
          className="shrink-0"
        >
          {arcs.map((s) => {
            const dim = hover != null && hover !== s.key
            return (
              <path
                key={s.key}
                d={arcPath(cx, cy, rOuter, rInner, s.a0, s.a1)}
                fill={SERIES_VAR(s.slot)}
                opacity={dim ? 0.35 : 1}
                stroke="var(--wk-surface)"
                strokeWidth={MARK.barGap}
                onMouseEnter={() => setHover(s.key)}
                onMouseLeave={() => setHover(null)}
                style={{ transition: 'opacity 140ms' }}
              />
            )
          })}

          {/* the hole earns its keep */}
          <text
            x={cx}
            y={cy - 6}
            textAnchor="middle"
            className="tnum"
            fontSize="22"
            fontWeight="700"
            fill="var(--wk-text)"
          >
            {hover
              ? fmt(arcs.find((s) => s.key === hover)?.value ?? 0)
              : (centerValue ?? fmt(total))}
          </text>
          <text x={cx} y={cy + 14} textAnchor="middle" fontSize="10.5" fill="var(--wk-text-muted)">
            {hover ? (arcs.find((s) => s.key === hover)?.label ?? '') : (centerLabel ?? 'Total')}
          </text>
        </svg>

        {/* Values beside the donut. Reading a magnitude off an arc is hard;
            reading it off a number is not. The arc carries proportion, the
            list carries the value. */}
        <ul className="min-w-[180px] space-y-1.5">
          {arcs.map((s) => (
            <li
              key={s.key}
              className="flex items-center justify-between gap-6 rounded-[var(--wk-radius-sm)] px-2 py-1 text-xs transition-colors"
              style={{ background: hover === s.key ? 'var(--wk-surface-alt)' : 'transparent' }}
              onMouseEnter={() => setHover(s.key)}
              onMouseLeave={() => setHover(null)}
            >
              <span className="inline-flex items-center gap-2">
                <span
                  aria-hidden
                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ background: SERIES_VAR(s.slot) }}
                />
                <span className="text-muted">{s.label}</span>
              </span>
              <span className="tnum shrink-0 font-semibold text-ink">
                {fmt(s.value)}
                <span className="ml-1.5 font-normal text-muted">
                  {(s.frac * 100).toFixed(1)}%
                </span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </ChartFrame>
  )
}

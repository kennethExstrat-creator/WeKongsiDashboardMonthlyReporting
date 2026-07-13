'use client'

import { useEffect, useRef, useState } from 'react'

import { ChartFrame, Tooltip, type ChangeSpec } from './ChartFrame'
import {
  MARK,
  SERIES_VAR,
  columnPath,
  compact,
  linearScale,
  niceTicks,
  resolveFormat,
  type Formatter,
  type Series,
} from './primitives'

type Props = {
  title: string
  subtitle?: string
  series: Series[]
  height?: number
  format?: Formatter
  action?: React.ReactNode
  footnote?: React.ReactNode
  /** Table view only: adds a change column from one series to the other. */
  change?: ChangeSpec
  categoryLabel?: string
  /** Stack the series instead of grouping them. Use for parts-of-a-whole
   *  over time; grouped for comparing independent magnitudes. */
  stacked?: boolean
  /** Horizontal bars — reach for these when the category labels are long
   *  (member statuses are). Rotated x-labels are an anti-pattern. */
  horizontal?: boolean
}

export function BarChart({
  title,
  subtitle,
  series,
  height = 260,
  format = 'number',
  action,
  footnote,
  change,
  categoryLabel,
  stacked = false,
  horizontal = false,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(720)
  const [hover, setHover] = useState<number | null>(null)
  const fmt = resolveFormat(format)

  // useEffect, NOT useMemo. useMemo runs DURING render, when wrapRef.current is
  // still null — so the early-return fired every time and the observer never
  // attached. The chart silently stayed at the 720px default and never filled
  // its container. An effect runs after the ref is populated, and its cleanup
  // actually disconnects.
  useEffect(() => {
    const el = wrapRef.current
    if (typeof ResizeObserver === 'undefined' || !el) return
    setW(el.getBoundingClientRect().width)
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const cats = series[0]?.data.map((d) => d.x) ?? []
  const n = cats.length

  const PAD = horizontal
    ? { top: 8, right: 56, bottom: 24, left: 130 }
    : { top: 16, right: 16, bottom: 30, left: 52 }

  const totals = cats.map((_, i) =>
    stacked
      ? series.reduce((a, s) => a + (s.data[i]?.y ?? 0), 0)
      : Math.max(...series.map((s) => s.data[i]?.y ?? 0)),
  )
  const ticks = niceTicks(0, Math.max(...totals, 1), 5)
  const vMax = ticks[ticks.length - 1]

  const iw = Math.max(w - PAD.left - PAD.right, 10)
  const ih = height - PAD.top - PAD.bottom

  const band = (horizontal ? ih : iw) / Math.max(n, 1)
  const groupN = stacked ? 1 : series.length
  // cap the mark and let the leftover be air — never fill the band
  const thick = Math.min(MARK.barMax, (band - 12) / groupN - (groupN > 1 ? MARK.barGap : 0))

  const vScale = horizontal
    ? linearScale(0, vMax, PAD.left, PAD.left + iw)
    : linearScale(0, vMax, PAD.top + ih, PAD.top)

  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      series={series}
      action={action}
      format={format}
      footnote={footnote}
      change={change}
      categoryLabel={categoryLabel}
    >
      <div ref={wrapRef} className="relative w-full">
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${w} ${height}`}
          role="img"
          aria-label={`${title}. ${subtitle ?? ''}`}
          onMouseLeave={() => setHover(null)}
        >
          {/* value gridlines — recessive, hairline, solid */}
          {ticks.map((t) => (
            <g key={t}>
              {horizontal ? (
                <line
                  x1={vScale(t)}
                  x2={vScale(t)}
                  y1={PAD.top}
                  y2={PAD.top + ih}
                  stroke="var(--wk-grid)"
                  strokeWidth={1}
                />
              ) : (
                <line
                  x1={PAD.left}
                  x2={w - PAD.right}
                  y1={vScale(t)}
                  y2={vScale(t)}
                  stroke="var(--wk-grid)"
                  strokeWidth={1}
                />
              )}
              <text
                x={horizontal ? vScale(t) : PAD.left - 10}
                y={horizontal ? height - 8 : vScale(t)}
                textAnchor={horizontal ? 'middle' : 'end'}
                dominantBaseline={horizontal ? 'auto' : 'middle'}
                className="tnum"
                fontSize="10"
                fill="var(--wk-axis-text)"
              >
                {compact(t)}
              </text>
            </g>
          ))}

          {cats.map((cat, i) => {
            const bandStart = (horizontal ? PAD.top : PAD.left) + i * band
            const isHover = hover === i

            return (
              <g
                key={cat}
                onMouseEnter={() => setHover(i)}
                /* hit target spans the whole band, not just the mark —
                   a 6px-tall bar is otherwise impossible to hover */
                style={{ cursor: 'default' }}
              >
                <rect
                  x={horizontal ? PAD.left : bandStart}
                  y={horizontal ? bandStart : PAD.top}
                  width={horizontal ? iw : band}
                  height={horizontal ? band : ih}
                  fill="transparent"
                />

                {/* category label */}
                <text
                  x={horizontal ? PAD.left - 10 : bandStart + band / 2}
                  y={horizontal ? bandStart + band / 2 : height - 10}
                  textAnchor={horizontal ? 'end' : 'middle'}
                  dominantBaseline={horizontal ? 'middle' : 'auto'}
                  fontSize="10.5"
                  fill={isHover ? 'var(--wk-text)' : 'var(--wk-axis-text)'}
                >
                  {cat}
                </text>

                {series.map((s, si) => {
                  const v = s.data[i]?.y ?? 0
                  if (v <= 0) return null
                  const slot = s.slot ?? si + 1
                  const c = SERIES_VAR(slot)

                  const below = stacked
                    ? series.slice(0, si).reduce((a, p) => a + (p.data[i]?.y ?? 0), 0)
                    : 0

                  const off = stacked
                    ? (band - thick) / 2
                    : (band - (thick * groupN + MARK.barGap * (groupN - 1))) / 2 +
                      si * (thick + MARK.barGap)

                  if (horizontal) {
                    const x0 = vScale(below)
                    const len = vScale(below + v) - x0
                    // 2px surface gap between touching stacked segments
                    const gap = stacked && si > 0 ? MARK.barGap : 0
                    return (
                      <g key={s.key}>
                        <path
                          transform={`translate(${x0 + gap + len} ${bandStart + off}) rotate(90)`}
                          d={columnPath(0, 0, thick, Math.max(len - gap, 0), MARK.barRadius)}
                          fill={c}
                          opacity={hover != null && !isHover ? 0.45 : 1}
                        />
                      </g>
                    )
                  }

                  const yTop = vScale(below + v)
                  const len = vScale(below) - yTop
                  const gap = stacked && si > 0 ? MARK.barGap : 0
                  return (
                    <path
                      key={s.key}
                      d={columnPath(
                        bandStart + off,
                        yTop,
                        thick,
                        Math.max(len - gap, 0),
                        MARK.barRadius,
                      )}
                      fill={c}
                      opacity={hover != null && !isHover ? 0.45 : 1}
                    />
                  )
                })}

                {/* Single series: value at the tip. Sparing direct labels beat
                    gridlines; a number on every mark of a multi-series chart
                    would be chaos, so we only do it when there is one. */}
                {series.length === 1 && (
                  <text
                    x={horizontal ? vScale(series[0].data[i]?.y ?? 0) + 8 : bandStart + band / 2}
                    y={horizontal ? bandStart + band / 2 : vScale(series[0].data[i]?.y ?? 0) - 7}
                    textAnchor={horizontal ? 'start' : 'middle'}
                    dominantBaseline={horizontal ? 'middle' : 'auto'}
                    className="tnum"
                    fontSize="10.5"
                    fontWeight="600"
                    fill="var(--wk-text)"
                  >
                    {fmt(series[0].data[i]?.y ?? 0)}
                  </text>
                )}
              </g>
            )
          })}
        </svg>

        {hover != null && series.length > 1 && (
          <Tooltip
            x={horizontal ? PAD.left + iw / 2 : PAD.left + hover * band + band / 2}
            y={horizontal ? PAD.top + hover * band : PAD.top}
            width={w}
            title={cats[hover]}
            rows={series.map((s, si) => ({
              label: s.label,
              value: fmt(s.data[hover]?.y ?? 0),
              color: SERIES_VAR(s.slot ?? si + 1),
            }))}
          />
        )}
      </div>
    </ChartFrame>
  )
}

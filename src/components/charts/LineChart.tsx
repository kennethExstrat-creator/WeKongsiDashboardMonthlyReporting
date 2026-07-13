'use client'

import { useEffect, useId, useRef, useState } from 'react'

import { ChartFrame, Tooltip } from './ChartFrame'
import {
  MARK,
  SERIES_VAR,
  compact,
  linePath,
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
  /** `true` draws a 12%-opacity wash under each line. Use it for ONE series, or
   *  for stacked-feeling magnitude — three overlapping washes is mud. */
  area?: boolean
  height?: number
  format?: Formatter
  action?: React.ReactNode
  footnote?: React.ReactNode
  /** Periods with no data (our Jan–May 2026 hole). The line BREAKS across these
   *  rather than interpolating — see the null handling below. */
  gaps?: string[]
  curve?: boolean
  yZero?: boolean
}

const PAD = { top: 16, right: 20, bottom: 28, left: 52 }

export function LineChart({
  title,
  subtitle,
  series,
  area = false,
  height = 260,
  format = 'number',
  action,
  footnote,
  gaps,
  curve = true,
  yZero = true,
}: Props) {
  const uid = useId().replace(/:/g, '')
  const wrapRef = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(720)
  const [hover, setHover] = useState<number | null>(null)
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const fmt = resolveFormat(format)

  // width observer — charts must survive a sidebar collapse or a window resize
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

  const shown = series.filter((s) => !hidden.has(s.key))
  const cats = series[0]?.data.map((d) => d.x) ?? []
  const n = cats.length

  const vals = shown.flatMap((s) => s.data.map((d) => d.y).filter((v): v is number => v != null))
  const lo = yZero ? Math.min(0, ...vals) : Math.min(...vals)
  const hi = Math.max(...vals, 1)
  const ticks = niceTicks(lo, hi, 5)
  const yMin = ticks[0]
  const yMax = ticks[ticks.length - 1]

  const iw = Math.max(w - PAD.left - PAD.right, 10)
  const ih = height - PAD.top - PAD.bottom

  const sx = (i: number) => PAD.left + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw)
  const sy = linearScale(yMin, yMax, PAD.top + ih, PAD.top)

  const gapSet = new Set(gaps ?? [])

  const toggle = (k: string) =>
    setHidden((prev) => {
      const next = new Set(prev)
      // never let the last visible series be switched off — an empty chart is a bug, not a view
      if (next.has(k)) next.delete(k)
      else if (series.length - next.size > 1) next.add(k)
      return next
    })

  /** Split a series into unbroken runs. A null (or a declared gap month) ENDS a
   *  run — the line does not span it. This is load-bearing: Jan–May 2026 is
   *  permanently missing, and a line drawn straight across that hole would
   *  assert five months of smooth growth we cannot evidence. */
  const runs = (s: Series): Array<Array<[number, number]>> => {
    const out: Array<Array<[number, number]>> = []
    let cur: Array<[number, number]> = []
    s.data.forEach((d, i) => {
      const dead = d.y == null || gapSet.has(d.x)
      if (dead) {
        if (cur.length) out.push(cur)
        cur = []
      } else {
        cur.push([sx(i), sy(d.y as number)])
      }
    })
    if (cur.length) out.push(cur)
    return out
  }

  const hoverRows =
    hover == null
      ? []
      : shown
          .map((s) => ({
            label: s.label,
            value: s.data[hover]?.y == null ? '—' : fmt(s.data[hover].y as number),
            color: SERIES_VAR(s.slot ?? series.indexOf(s) + 1),
          }))
          .filter(Boolean)

  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      series={series}
      action={action}
      format={format}
      hidden={hidden}
      onToggle={toggle}
      footnote={footnote}
    >
      <div ref={wrapRef} className="relative w-full">
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${w} ${height}`}
          role="img"
          aria-label={`${title}. ${subtitle ?? ''}`}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            const px = ((e.clientX - r.left) / r.width) * w
            const i = Math.round(((px - PAD.left) / iw) * (n - 1))
            setHover(i >= 0 && i < n ? i : null)
          }}
        >
          <defs>
            {series.map((s, i) => {
              const c = SERIES_VAR(s.slot ?? i + 1)
              return (
                <linearGradient key={s.key} id={`${uid}-g${i}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={c} stopOpacity={MARK.areaOpacity * 1.6} />
                  <stop offset="100%" stopColor={c} stopOpacity={0} />
                </linearGradient>
              )
            })}
          </defs>

          {/* Gridlines: horizontal only, hairline, solid, recessive. Never dashed. */}
          {ticks.map((t) => (
            <g key={t}>
              <line
                x1={PAD.left}
                x2={w - PAD.right}
                y1={sy(t)}
                y2={sy(t)}
                stroke="var(--wk-grid)"
                strokeWidth={MARK.gridWidth}
              />
              <text
                x={PAD.left - 10}
                y={sy(t)}
                textAnchor="end"
                dominantBaseline="middle"
                className="tnum"
                fontSize="10"
                fill="var(--wk-axis-text)"
              >
                {compact(t)}
              </text>
            </g>
          ))}

          {/* A declared gap gets a visible band — absence is drawn, not implied. */}
          {cats.map((c, i) =>
            gapSet.has(c) ? (
              <rect
                key={c}
                x={sx(i) - iw / (n - 1) / 2}
                y={PAD.top}
                width={iw / (n - 1)}
                height={ih}
                fill="var(--wk-grid)"
                opacity={0.5}
              />
            ) : null,
          )}

          {/* x labels — thinned so they never collide */}
          {cats.map((c, i) => {
            const every = Math.ceil(n / Math.max(Math.floor(iw / 56), 1))
            if (i % every !== 0 && i !== n - 1) return null
            return (
              <text
                key={c}
                x={sx(i)}
                y={height - 8}
                textAnchor="middle"
                fontSize="10"
                fill="var(--wk-axis-text)"
              >
                {c}
              </text>
            )
          })}

          {/* crosshair under the marks so it never sits on top of the data */}
          {hover != null && (
            <line
              x1={sx(hover)}
              x2={sx(hover)}
              y1={PAD.top}
              y2={PAD.top + ih}
              stroke="var(--wk-axis)"
              strokeWidth={1}
            />
          )}

          {shown.map((s) => {
            const slot = s.slot ?? series.indexOf(s) + 1
            const c = SERIES_VAR(slot)
            const gi = series.indexOf(s)
            return (
              <g key={s.key}>
                {area &&
                  runs(s).map((run, k) => (
                    <path
                      key={k}
                      d={`${linePath(run, curve)} L ${run[run.length - 1][0]} ${sy(yMin)} L ${run[0][0]} ${sy(yMin)} Z`}
                      fill={`url(#${uid}-g${gi})`}
                    />
                  ))}
                {runs(s).map((run, k) => (
                  <path
                    key={k}
                    d={linePath(run, curve)}
                    fill="none"
                    stroke={c}
                    strokeWidth={MARK.lineWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ))}

                {/* end dot: identifies the series without a label on every point */}
                {(() => {
                  const rs = runs(s)
                  const last = rs[rs.length - 1]?.[rs[rs.length - 1].length - 1]
                  if (!last) return null
                  return (
                    <circle
                      cx={last[0]}
                      cy={last[1]}
                      r={MARK.dotRadius}
                      fill={c}
                      stroke="var(--wk-surface)"
                      strokeWidth={MARK.dotRing}
                    />
                  )
                })()}

                {/* hover dot */}
                {hover != null && s.data[hover]?.y != null && !gapSet.has(cats[hover]) && (
                  <circle
                    cx={sx(hover)}
                    cy={sy(s.data[hover].y as number)}
                    r={MARK.dotRadius}
                    fill={c}
                    stroke="var(--wk-surface)"
                    strokeWidth={MARK.dotRing}
                  />
                )}
              </g>
            )
          })}
        </svg>

        {hover != null && hoverRows.length > 0 && (
          <Tooltip
            x={sx(hover)}
            y={PAD.top + 8}
            width={w}
            title={gapSet.has(cats[hover]) ? `${cats[hover]} — no data` : cats[hover]}
            rows={hoverRows}
          />
        )}
      </div>
    </ChartFrame>
  )
}

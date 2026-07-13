'use client'

import { useId, useState, type ReactNode } from 'react'

import { num, pct } from '@/lib/format'

import { SERIES_VAR, resolveFormat, type Formatter, type Series } from './primitives'

/**
 * Every chart is wrapped in this. It supplies the three things that stop
 * identity ever resting on colour alone:
 *
 *   1. A LEGEND whenever there are ≥ 2 series (and never for 1 — with one
 *      colour, the title already says what is plotted; a one-swatch box is
 *      restating the title and costs space).
 *   2. A TABLE VIEW. This is not a nicety. Two slots in our validated palette
 *      (yellow, magenta) sit below 3:1 on white — legal only under the relief
 *      rule, which obligates a table or visible labels. Removing this toggle
 *      would make the palette non-compliant.
 *   3. <figure>/<figcaption> semantics, so a screen reader gets the title.
 */

/**
 * A change column in the table view: the movement from series `from` to series `to`.
 *
 * OPT-IN, and it has to be. Subtracting one series from another is only meaningful
 * when both are the SAME measure at two points in time — the status mix at two
 * snapshots. On a chart whose series are different measures, the difference between
 * them is a number with no referent, so this stays off unless a caller asks for it.
 *
 * `header` must name the WINDOW the change spans. Across a hole in the snapshot
 * calendar, a bare "Change" invites the reader to hear "per month" — and a movement
 * between two non-adjacent snapshots is the one thing it is not. See the `movers`
 * note in the overview page.
 */
export type ChangeSpec = {
  /** Series key holding the EARLIER value — the base the percentage is taken against. */
  from: string
  /** Series key holding the LATER value. */
  to: string
  header: string
}

export type ChartFrameProps = {
  title: string
  subtitle?: string
  series: Series[]
  /** Right-hand slot: a period picker, a toggle, a "view all" link. */
  action?: ReactNode
  /** Table view only. Off unless the series are the same measure at two times. */
  change?: ChangeSpec
  /** Header for the first (category) column. It is not always a period — the
   *  status-mix chart's categories are statuses. */
  categoryLabel?: string
  /** Formats values in the table view. A STRING spec, not a function — a
   *  function prop cannot cross the RSC boundary from a Server Component. */
  format?: Formatter
  /** Hidden series keys (legend click toggles). Colour follows the ENTITY, so
   *  hiding one must NOT repaint the others — that is why slot is on the series. */
  hidden?: Set<string>
  onToggle?: (key: string) => void
  footnote?: ReactNode
  children: ReactNode
}

/**
 * A change always carries its sign — a bare number in a change column cannot be
 * read. The minus is U+2212, not a hyphen, so it lines up under the plus in a
 * tabular-figures column.
 */
const sign = (n: number) => (n === 0 ? '' : n < 0 ? '−' : '+')
const asDelta = (n: number) => `${sign(n)}${num(Math.abs(n))}`
const asPct = (delta: number, base: number) => `${sign(delta)}${pct(Math.abs(delta / base))}`

export function ChartFrame({
  title,
  subtitle,
  series,
  action,
  change,
  categoryLabel = 'Period',
  format = 'number',
  hidden,
  onToggle,
  footnote,
  children,
}: ChartFrameProps) {
  const [showTable, setShowTable] = useState(false)
  const id = useId()
  const fmt = resolveFormat(format)

  const categories = series[0]?.data.map((d) => d.x) ?? []

  // Resolved by KEY, never by position. The caller names which series is the
  // earlier one; inferring it from the array order would silently invert every
  // percentage the day someone reorders the series.
  const from = change && series.find((s) => s.key === change.from)
  const to = change && series.find((s) => s.key === change.to)
  const showChange = Boolean(from && to)

  /**
   * Growth from a base of zero is not 0%, and it is not infinity — it is undefined.
   * A status with no members in the earlier snapshot and 1,139 in the later one has
   * no meaningful percentage, so it reports the count and says "new" rather than
   * inventing a denominator.
   */
  function changeAt(i: number) {
    const a = from?.data[i]?.y
    const b = to?.data[i]?.y
    if (a == null || b == null) return { delta: '—', percent: '—' }
    if (a === 0 && b === 0) return { delta: '—', percent: '—' }
    const d = b - a
    return { delta: asDelta(d), percent: a === 0 ? 'new' : asPct(d, a) }
  }

  return (
    <figure
      className="rounded-[var(--wk-radius-lg)] border border-line-soft bg-surface p-5 shadow-soft"
      aria-labelledby={`${id}-t`}
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <figcaption id={`${id}-t`} className="text-[0.9375rem] font-semibold text-primary">
            {title}
          </figcaption>
          {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {action}
          <button
            type="button"
            onClick={() => setShowTable((v) => !v)}
            aria-pressed={showTable}
            className="rounded-[var(--wk-radius-pill)] border border-line px-2.5 py-1 text-[0.6875rem] font-medium text-muted transition-colors hover:bg-surface-alt hover:text-ink"
          >
            {showTable ? 'Chart' : 'Table'}
          </button>
        </div>
      </div>

      {showTable ? (
        <div className="max-h-[320px] overflow-auto rounded-[var(--wk-radius)] border border-line-soft">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-surface-alt">
              <tr>
                <th className="px-3 py-2 text-left font-semibold text-muted">{categoryLabel}</th>
                {series.map((s) => (
                  <th key={s.key} className="px-3 py-2 text-right font-semibold text-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className="inline-block h-2 w-2 shrink-0 rounded-full"
                        style={{ background: SERIES_VAR(s.slot ?? 1) }}
                      />
                      {s.label}
                    </span>
                  </th>
                ))}
                {showChange && (
                  <th
                    scope="col"
                    className="whitespace-nowrap border-l border-line-soft px-3 py-2 text-right font-semibold text-muted"
                  >
                    {change!.header}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {categories.map((c, i) => (
                <tr key={c} className="border-t border-line-soft">
                  <td className="px-3 py-1.5 text-ink">{c}</td>
                  {series.map((s) => {
                    const v = s.data[i]?.y
                    return (
                      <td key={s.key} className="tnum px-3 py-1.5 text-right text-ink">
                        {v == null ? '—' : fmt(v)}
                      </td>
                    )
                  })}
                  {showChange &&
                    (() => {
                      const { delta, percent } = changeAt(i)
                      return (
                        /* Deliberately NOT coloured green/red by sign. These rows are
                           statuses: +137 is good news on Active and bad news on
                           Terminated. A palette that calls every rise a gain would be
                           asserting a judgement the number does not carry. */
                        <td className="tnum whitespace-nowrap border-l border-line-soft px-3 py-1.5 text-right">
                          <span className="font-medium text-ink">{percent}</span>
                          <span className="ml-1.5 text-muted">{delta}</span>
                        </td>
                      )
                    })()}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        children
      )}

      {/* Legend for >= 2 series. Never for 1. */}
      {series.length >= 2 && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-soft pt-3">
          {series.map((s) => {
            const off = hidden?.has(s.key)
            const color = SERIES_VAR(s.slot ?? 1)
            const Tag = onToggle ? 'button' : 'span'
            return (
              <Tag
                key={s.key}
                {...(onToggle
                  ? {
                      type: 'button' as const,
                      onClick: () => onToggle(s.key),
                      'aria-pressed': !off,
                    }
                  : {})}
                className={`inline-flex items-center gap-2 text-xs transition-opacity ${
                  off ? 'opacity-35' : ''
                } ${onToggle ? 'cursor-pointer hover:opacity-80' : ''}`}
              >
                {/* a short line-key, matching how the series is actually drawn */}
                <span
                  aria-hidden
                  className="inline-block h-[3px] w-4 shrink-0 rounded-full"
                  style={{ background: color }}
                />
                {/* Text wears TEXT tokens, never the series colour. The swatch
                    beside it carries identity — a pale yellow label would be
                    illegible. */}
                <span className="text-muted">{s.label}</span>
              </Tag>
            )
          })}
        </div>
      )}

      {/* text-muted, NOT text-faint. Footnotes here carry the load-bearing
          disclosures — "these five months are permanently lost", the axis
          abbreviation. text-faint is 3.14:1 and fails AA; it is a decorative
          token, not a text one. */}
      {footnote && <div className="mt-3 text-[0.6875rem] text-muted">{footnote}</div>}
    </figure>
  )
}

/** Shared tooltip. Positioned by the caller; it never renders its own colour as text. */
export function Tooltip({
  x,
  y,
  title,
  rows,
  width,
}: {
  x: number
  y: number
  title: string
  rows: { label: string; value: string; color: string }[]
  width: number
}) {
  // flip before the edge rather than letting it clip
  const flip = x > width - 150
  return (
    <div
      className="pointer-events-none absolute z-20 min-w-[140px] rounded-[var(--wk-radius)] border border-line bg-surface px-3 py-2 shadow-lift"
      style={{
        left: flip ? undefined : x + 14,
        right: flip ? width - x + 14 : undefined,
        top: Math.max(y - 12, 4),
      }}
      role="tooltip"
    >
      <div className="mb-1.5 text-[0.6875rem] font-semibold text-ink">{title}</div>
      <div className="space-y-1">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center justify-between gap-4 text-[0.6875rem]">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: r.color }}
              />
              <span className="text-muted">{r.label}</span>
            </span>
            <span className="tnum font-semibold text-ink">{r.value}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

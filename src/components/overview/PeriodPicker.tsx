'use client'

import { usePathname, useRouter } from 'next/navigation'
import { useTransition } from 'react'

/**
 * The reporting-period selector. It lives ON THE HERO PANEL, which is why the
 * caption is white and the control itself wears `bg-surface` rather than
 * `bg-white`: in dark mode `bg-white` would put near-white text on white.
 *
 * The value written to the URL is the PERIOD LABEL (?period=Jun-26), not the
 * surrogate key, so a link to a month is readable and quotable. The server
 * re-resolves the label against mart.v_timeline on every render — this component
 * only ever PROPOSES the next URL. It holds no state that could drift from the
 * report the server rendered.
 */
export function PeriodPicker({
  periods,
  current,
}: {
  /** Loaded months only, oldest → newest. */
  periods: string[]
  current: string
}) {
  const router = useRouter()
  const pathname = usePathname()
  const [pending, start] = useTransition()

  return (
    <label className={`flex items-center gap-2.5 transition-opacity ${pending ? 'opacity-60' : ''}`}>
      <span className="text-xs font-medium uppercase tracking-wide text-white/90">
        Reporting period
      </span>
      <select
        value={current}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.value
          start(() =>
            router.push(`${pathname}?period=${encodeURIComponent(next)}`, { scroll: false }),
          )
        }}
        className="cursor-pointer rounded-pill border border-line bg-surface px-3.5 py-1.5 text-sm font-semibold text-ink shadow-soft disabled:cursor-wait"
      >
        {periods.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
    </label>
  )
}

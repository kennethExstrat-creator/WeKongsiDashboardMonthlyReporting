'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTransition } from 'react'

import { num } from '@/lib/format'

/**
 * The controls for the status chart: COMPARE and FILTER.
 *
 * They live in the chart's `action` slot, beside its Table toggle, and they hold
 * NO STATE. Everything is in the URL — so a filtered comparison is a link you can
 * paste into a message, the back button undoes exactly one decision, and the server
 * re-derives the whole view from `searchParams` on every render. A local `useState`
 * here would be a second source of truth that could disagree with the chart it sits
 * on top of, which on a page a CFO reads is not a bug, it is a misstatement.
 *
 * ⚠️ THE COMPARE LABEL NAMES THE MONTH. It never says "previous month", and neither
 * may anything else on this page, because the previous month is very often not what
 * this compares against: Jan-26 … May-26 do not exist, so the snapshot before Jun-26
 * is Dec-25, SIX months back. `compareLabel` is the label of the previous snapshot we
 * actually HOLD, resolved on the server from mart.v_timeline. Do not "improve" this
 * to a generic "Compare previous month" — that single word would turn a six-month
 * drift into a monthly one, which is the exact fabrication this report exists to stop.
 */

export type StatusOption = {
  /** The status CODE ('Active') — the value written to ?status=. Stable, quotable. */
  code: string
  /** The display name ('Reactivating (Suspended)'). */
  label: string
  /** Members with this status in the SELECTED month. */
  count: number
}

export function ChartControls({
  compare,
  compareLabel,
  status,
  statuses,
}: {
  compare: boolean
  /** The previous LOADED snapshot's label — null when none exists (the earliest month). */
  compareLabel: string | null
  /** The active status filter, as a code. null = all statuses. */
  status: string | null
  /** Every status in the selected month, already ordered by sort_order. */
  statuses: StatusOption[]
}) {
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams()
  const [pending, start] = useTransition()

  /**
   * Mutate the CURRENT query string rather than building a new one, so ?period=
   * — and anything a future section adds — survives every toggle. `replace`, not
   * `push`: choosing a filter is refining one view, not navigating to another, and
   * it should not cost the reader a back-button press each time. `scroll: false`
   * keeps the page where it is; a control that jumps you to the top when you use it
   * feels broken.
   */
  const go = (mutate: (p: URLSearchParams) => void) => {
    const params = new URLSearchParams(search.toString())
    mutate(params)
    const q = params.toString()
    start(() => router.replace(q ? `${pathname}?${q}` : pathname, { scroll: false }))
  }

  const canCompare = compareLabel != null

  return (
    <div
      aria-busy={pending}
      className={`flex flex-wrap items-center justify-end gap-2 transition-opacity ${
        pending ? 'opacity-60' : ''
      }`}
    >
      {/* COMPARE. Sized to the Table toggle it sits next to — same radius, same
          padding, same 11px label — so the row reads as one set of controls rather
          than as a bolt-on. */}
      <button
        type="button"
        disabled={!canCompare || pending}
        aria-pressed={compare}
        title={
          canCompare
            ? `Show ${compareLabel} beside this month for comparison`
            : 'This is the earliest snapshot we hold — there is nothing before it to compare against'
        }
        onClick={() =>
          go((p) => {
            if (compare) p.delete('compare')
            else p.set('compare', '1')
          })
        }
        /* Disabled state is drawn with COLOUR, not opacity: opacity on tinted text
           multiplies down the contrast of whatever is behind it, and text-muted
           (4.73:1) stays legible where `opacity-50` would not. */
        className={`rounded-pill border px-2.5 py-1 text-[0.6875rem] font-medium transition-colors ${
          compare
            ? 'border-primary bg-primary text-primary-fg'
            : 'border-line text-muted hover:bg-surface-alt hover:text-ink'
        } disabled:cursor-not-allowed disabled:border-line-soft disabled:bg-surface disabled:text-muted disabled:hover:bg-surface`}
      >
        {canCompare ? `Compare ${compareLabel}` : 'Nothing to compare'}
      </button>

      {/* FILTER. A native <select> on purpose: it is keyboard- and screen-reader-
          complete for free, and eleven options do not warrant a bespoke listbox. */}
      <select
        aria-label="Filter the chart by member status"
        value={status ?? ''}
        disabled={pending}
        onChange={(e) =>
          go((p) => {
            const next = e.target.value
            if (next) p.set('status', next)
            else p.delete('status')
          })
        }
        className="cursor-pointer rounded-pill border border-line bg-surface px-2.5 py-1 text-[0.6875rem] font-medium text-ink disabled:cursor-wait"
      >
        <option value="">All statuses</option>
        {statuses.map((s) => (
          <option key={s.code} value={s.code}>
            {`${s.label} (${num(s.count)})`}
          </option>
        ))}
      </select>
    </div>
  )
}

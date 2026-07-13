import Link from 'next/link'

import { supabaseServer } from '@/lib/supabase/server'

/**
 * The whole reason this exists:
 *
 * Jan–May 2026 were lost because a manual download window was missed and the
 * source system keeps no history. That data is gone permanently. The single
 * cheapest thing we can do to stop it happening again is refuse to let a
 * missed month be quiet.
 *
 * `mart.v_import_overdue` should always be empty. If it isn't, this shouts on
 * every page until someone imports the file.
 */
export async function OverdueBanner() {
  let overdue: { label: string; days_overdue: number }[] = []
  let unreadable = false

  try {
    const sb = await supabaseServer()
    const { data, error } = await sb
      .schema('mart')
      .from('v_import_overdue')
      .select('label, days_overdue')
      .order('period_month')

    // PostgREST reports failure in `error` — IT DOES NOT THROW. So a bare
    // `const { data } = ...` turns an RLS denial or an 8s timeout into `[]`,
    // which reads as "nothing is overdue" and makes this banner vanish.
    //
    // This is the one component in the app whose entire purpose is to refuse to
    // be quiet. Silence here is indistinguishable from "all good" — and the
    // failure it is guarding against costs a month of data permanently. So a
    // failed read must SHOUT, not disappear.
    if (error) unreadable = true
    else overdue = data ?? []
  } catch {
    // No Supabase env at all (fresh clone). There is no data to lose yet, and a
    // dev with no .env.local does not need a scary red banner. Stay quiet.
    return null
  }

  if (unreadable) {
    return (
      <div
        role="alert"
        className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 border-l-4 border-l-warning bg-warning/10 px-5 py-4 text-sm shadow-soft"
      >
        <span className="font-semibold text-ink">Import status could not be checked</span>
        <span className="min-w-0 flex-1 text-ink">
          Do not read this as &ldquo;nothing is due&rdquo;. The check itself failed, so a
          month could be overdue right now without this saying so. An unimported month is
          lost permanently.
        </span>
        <Link
          href="/calendar"
          className="shrink-0 rounded-pill border border-line bg-surface px-4 py-2 font-medium text-ink hover:bg-surface-alt"
        >
          Check manually
        </Link>
      </div>
    )
  }

  if (overdue.length === 0) return null

  const worst = Math.max(...overdue.map((o) => o.days_overdue))
  const months = overdue.map((o) => o.label).join(', ')

  // A designed card inside the content column, not a browser-style error strip —
  // but still the loudest thing on the page: danger tint, danger rule down the
  // left edge, and a filled button. Quiet here costs five months of data.
  return (
    <div
      role="alert"
      className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-danger/25 border-l-4 border-l-danger bg-danger/10 px-5 py-4 text-sm shadow-soft"
    >
      <span className="font-semibold text-danger">
        {overdue.length === 1 ? 'Snapshot not imported' : `${overdue.length} snapshots not imported`}
      </span>
      <span className="min-w-0 flex-1 text-ink">
        {months} {overdue.length === 1 ? 'is' : 'are'} missing
        {worst > 0 && ` — oldest is ${worst} days overdue`}. The source system does not
        retain history, so an unimported month is lost permanently.
      </span>
      {/* danger-bg/fg, not bg-danger + white: the semantic danger token
          lightens in dark mode and white on it is 2.69:1, which fails AA. */}
      <Link
        href="/import"
        className="shrink-0 rounded-pill bg-danger-bg px-4 py-2 font-medium text-danger-fg hover:opacity-90"
      >
        Import now
      </Link>
    </div>
  )
}

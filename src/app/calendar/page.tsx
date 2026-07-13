import Link from 'next/link'
import type { ComponentProps, CSSProperties, ReactNode } from 'react'

import { Badge, Card, EmptyState, PageHeader, Stat, Table, Td, Th } from '@/components/ui'
import { date, money, num } from '@/lib/format'
import { supabaseServer } from '@/lib/supabase/server'

/**
 * DATA HEALTH.
 *
 * This module answers exactly one question: CAN I TRUST THIS DATA? Everything on
 * the page is evidence for or against that, and nothing else belongs here. The
 * Overview is a written report; this is the audit that stands behind it.
 *
 * It reports four different KINDS of doubt, and they are not interchangeable:
 *
 *   1. COMPLETENESS — which months we hold. Jan-26 … May-26 do not exist and never
 *      will: the source shows only the member base as it stands today, and the
 *      manual download window was missed. A lost month is NOT a zero — a zero is a
 *      measurement, a hole is the absence of one. So a lost month never renders a
 *      number, and the series rail under the strip physically BREAKS across the
 *      gap, exactly as every chart in this app is required to.
 *
 *   2. MOVEMENT — the anomaly detector. Every row can be perfectly well-formed and
 *      the month can still be wrong. Only a comparison against the previous month
 *      reveals it, which is how a 689-member fee-exempt cohort collapsed to 12 and
 *      went unnoticed for six months.
 *
 *   3. QUALITY — what the pipeline had to REPAIR to load the month at all. A
 *      repaired row used to look identical to a clean one; these columns are the
 *      only place the repair is visible, and a jump in them is the first sign the
 *      upstream export has degraded again.
 *
 *   4. THE RULES themselves, read from core.cleaning_rule so that what this page
 *      SAYS the pipeline does and what it actually DOES cannot drift apart.
 *
 * Tone: the historical loss is settled fact — state it calmly, once. Anything
 * currently OVERDUE is still recoverable and gets genuine urgency at the top.
 *
 * ⚠️ Any query on this page that fails must SAY SO. PostgREST reports failure in
 * `error` and does not throw; a swallowed error that renders as an empty table is
 * this screen reporting "all clear" at the exact moment it has lost the ability to
 * tell. That is the worst bug this product can have. Every section below has its
 * own error surface for that reason.
 */

export const metadata = { title: 'Data Health — WeKongsi Reporting' }

/**
 * NEVER CACHE THIS PAGE.
 *
 * Every read below happens inside `if (configured)`, so a build with no Supabase
 * env in scope never touches cookies() — nothing marks the route dynamic, and Next
 * is free to prerender the "Not connected" shell and serve it as a static page
 * forever. This is the one screen where a stale render is a lie with consequences:
 * "0 months overdue" cached from a build is indistinguishable from "0 months
 * overdue" measured a second ago, and the month it fails to shout about is gone
 * permanently. Freshness here is a correctness requirement, not a preference.
 */
export const dynamic = 'force-dynamic'

/* =================================================================
   Shape of the world
   ================================================================= */

type PeriodState = 'loaded' | 'unavailable' | 'expected'

type TimelineRow = {
  period_month: string
  label: string
  state: PeriodState
  period_id: number | null
  row_count: number | null
  retrieved_at: string | null
  note: string | null
  is_gap: boolean
}

type OverdueRow = {
  period_month: string
  label: string
  days_overdue: number
}

type HealthRow = {
  months_loaded: number
  months_lost: number
  months_overdue: number
  people: number
  people_bad_nric: number
  memberships: number
  snapshot_rows: number
  rejected_rows_all_time: number
  latest_month: string | null
}

type QualityRow = {
  period_id: number
  period_month: string
  label: string
  state: PeriodState
  rows_loaded: number
  nric_repaired: number
  nric_unparseable: number
  birth_date_missing: number
  placeholder_contact: number
  test_accounts: number
  paying_but_empty_account: number
  implausible_age: number
  negative_balance: number
}

type MovementRow = {
  period_id: number
  period_month: string
  label: string
  prev_label: string | null
  prev_period_month: string | null
  records: number
  active: number
  fee_exempt: number
  pool: number
  d_records: number | null
  d_active: number | null
  d_fee_exempt: number | null
  d_pool: number | null
  pct_active: number | null
  pct_pool: number | null
  pct_fee_exempt: number | null
  /** NULL on the first snapshot — there is nothing to compare it against. */
  needs_review: boolean | null
  spans_gap: boolean | null
}

type CleaningRule = {
  rule_id: number
  code: string
  title: string
  what: string
  why: string
  action: string
  sort_order: number
}

type BadgeTone = NonNullable<ComponentProps<typeof Badge>['tone']>

/* =================================================================
   Lookups
   ================================================================= */

const STATE_TONE: Record<PeriodState, BadgeTone> = {
  loaded: 'active',
  unavailable: 'terminal',
  expected: 'risk',
}

const STATE_LABEL: Record<PeriodState, string> = {
  loaded: 'Loaded',
  unavailable: 'Permanently lost',
  expected: 'Not imported',
}

/**
 * The four things the pipeline can do with a bad row, hardest first. The ORDER is
 * the message: it blocks, then it repairs what it can prove, then it quarantines
 * what it cannot, and only then does it let something through with a mark on it.
 */
const ACTION_ORDER = ['block', 'repair', 'reject', 'flag'] as const
type RuleAction = (typeof ACTION_ORDER)[number]

const ACTION_META: Record<RuleAction, { tone: BadgeTone; verb: string; blurb: string }> = {
  block: {
    tone: 'terminal',
    verb: 'Block',
    blurb: 'Stops the import entirely. Nothing is loaded until a human looks at it.',
  },
  repair: {
    tone: 'active',
    verb: 'Repair',
    blurb: 'Fixed automatically, by a rule that can PROVE the fix — never by a guess.',
  },
  reject: {
    tone: 'risk',
    verb: 'Reject',
    blurb: 'The row is quarantined and shown to you. It is never guessed at.',
  },
  flag: {
    tone: 'neutral',
    verb: 'Flag',
    blurb: 'The row loads, but it is marked — and excluded from reporting where it must be.',
  },
}

/** An action we have never seen before must be visible, not silently dropped. */
const UNKNOWN_META = {
  tone: 'neutral' as BadgeTone,
  verb: 'Other',
  blurb: 'An action this page does not recognise. Treat it as unreviewed.',
}

function isRuleAction(a: string): a is RuleAction {
  return (ACTION_ORDER as readonly string[]).includes(a)
}

/** The hatch that makes a lost month read as texture — an absence — not a fill. */
const HATCH: CSSProperties = {
  backgroundImage:
    'repeating-linear-gradient(135deg, currentColor 0 2px, transparent 2px 9px)',
}

/* =================================================================
   Small numeric helpers
   ================================================================= */

// U+2212 MINUS, not a hyphen: these sit next to tabular figures.
const sign = (n: number) => (n > 0 ? '+' : n < 0 ? '−' : '±')

const signedNum = (n: number | null | undefined) =>
  n == null ? '—' : `${sign(n)}${num(Math.abs(n))}`

const signedMoney = (n: number | null | undefined) =>
  n == null ? '—' : `${sign(n)}${money(Math.abs(n))}`

/**
 * v_period_movement returns pct_* ALREADY as a percentage (−98.3, not −0.983), so
 * this must NOT go through lib/format's pct(), which multiplies by 100.
 */
const signedPct = (n: number | null | undefined) =>
  n == null ? null : `${sign(n)}${Math.abs(n).toFixed(1)}%`

/** Months of calendar between two 'YYYY-MM-DD' period months, EXCLUSIVE of both. */
function monthsMissingBetween(prev: string, cur: string): number {
  const [py, pm] = prev.split('-').map(Number)
  const [cy, cm] = cur.split('-').map(Number)
  if (!py || !pm || !cy || !cm) return 0
  return Math.max(0, (cy - py) * 12 + (cm - pm) - 1)
}

/** Contiguous runs of permanently-lost months, so the caption can span the hole. */
function lostRuns(rows: TimelineRow[]): { start: number; length: number }[] {
  const runs: { start: number; length: number }[] = []
  let start = -1

  rows.forEach((row, i) => {
    if (row.state === 'unavailable') {
      if (start === -1) start = i
    } else if (start !== -1) {
      runs.push({ start, length: i - start })
      start = -1
    }
  })
  if (start !== -1) runs.push({ start, length: rows.length - start })

  return runs
}

/** A list of labels, read aloud: "Jun-26", "Dec-25 and Jun-26", "a, b and c". */
function joinLabels(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? ''
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}

/* =================================================================
   Page
   ================================================================= */

export default async function DataHealthPage() {
  let timeline: TimelineRow[] = []
  let overdue: OverdueRow[] = []
  let loadError: string | null = null

  // These three are ADDITIVE surfaces. A failure in any one of them must not take
  // the whole page down — but it must never render as an empty, reassuring table
  // either. Each carries its own error, and each section says so in place.
  let health: HealthRow | null = null
  let healthError: string | null = null
  let quality: QualityRow[] = []
  let qualityError: string | null = null
  let movement: MovementRow[] = []
  let movementError: string | null = null
  let rules: CleaningRule[] = []
  let rulesError: string | null = null

  // Distinguish "no env" from "the query failed" up front. Inferring it from a
  // thrown exception conflates the two, and they need very different responses.
  const configured = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
  )

  if (configured) {
    try {
      const sb = await supabaseServer()

      // Every one of these is bounded by the age of the community (one row per
      // month) or by the rule book (14 rows). Nothing here can approach
      // PostgREST's 1000-row cap, and nothing pulls a member row.
      const [timelineRes, overdueRes, healthRes, qualityRes, movementRes, rulesRes] =
        await Promise.all([
          sb
            .schema('mart')
            .from('v_timeline')
            .select(
              'period_month, label, state, period_id, row_count, retrieved_at, note, is_gap',
            )
            .order('period_month', { ascending: true })
            .limit(600)
            .returns<TimelineRow[]>(),
          sb
            .schema('mart')
            .from('v_import_overdue')
            .select('period_month, label, days_overdue')
            .order('period_month', { ascending: true })
            .returns<OverdueRow[]>(),
          sb
            .schema('mart')
            .from('v_data_health')
            .select(
              'months_loaded, months_lost, months_overdue, people, people_bad_nric, memberships, snapshot_rows, rejected_rows_all_time, latest_month',
            )
            .maybeSingle<HealthRow>(),
          sb
            .schema('mart')
            .from('v_data_quality')
            .select(
              'period_id, period_month, label, state, rows_loaded, nric_repaired, nric_unparseable, birth_date_missing, placeholder_contact, test_accounts, paying_but_empty_account, implausible_age, negative_balance',
            )
            .order('period_month', { ascending: true })
            .limit(600)
            .returns<QualityRow[]>(),
          sb
            .schema('mart')
            .from('v_period_movement')
            .select(
              'period_id, period_month, label, prev_label, prev_period_month, records, active, fee_exempt, pool, d_records, d_active, d_fee_exempt, d_pool, pct_active, pct_pool, pct_fee_exempt, needs_review, spans_gap',
            )
            .order('period_month', { ascending: true })
            .limit(600)
            .returns<MovementRow[]>(),
          sb
            .schema('core')
            .from('cleaning_rule')
            .select('rule_id, code, title, what, why, action, sort_order')
            .order('sort_order', { ascending: true })
            .limit(200)
            .returns<CleaningRule[]>(),
        ])

      // The timeline and the overdue list are LOAD-BEARING: without them the page
      // cannot say which months are held and which are owed, which is its entire
      // reason to exist. Falling through to `?? []` would render an RLS denial or
      // a statement timeout as "no snapshot periods yet" — this screen would
      // report that no months exist at the exact moment it went blind. Fail loudly.
      const failure = timelineRes.error ?? overdueRes.error
      if (failure) {
        loadError = failure.message
      } else {
        timeline = timelineRes.data ?? []
        overdue = overdueRes.data ?? []
      }

      healthError = healthRes.error?.message ?? null
      health = healthRes.data ?? null

      qualityError = qualityRes.error?.message ?? null
      quality = qualityRes.data ?? []

      movementError = movementRes.error?.message ?? null
      movement = movementRes.data ?? []

      rulesError = rulesRes.error?.message ?? null
      rules = rulesRes.data ?? []
    } catch (err) {
      loadError = err instanceof Error ? err.message : 'Unknown error.'
    }
  }

  if (loadError) {
    return (
      <Shell>
        <EmptyState title="Could not read the data health checks">
          The month list could not be read, so this page cannot confirm which snapshots are
          held, which are missing, or whether anything is wrong with them.{' '}
          <strong className="font-semibold text-ink">Do not read this as “all clear.”</strong>
          <span className="mt-3 block rounded-md border border-danger/25 bg-danger/5 px-3 py-2 font-mono text-xs text-danger">
            {loadError}
          </span>
        </EmptyState>
      </Shell>
    )
  }

  if (!configured) {
    return (
      <Shell>
        <EmptyState title="Not connected to Supabase">
          Set <Code>NEXT_PUBLIC_SUPABASE_URL</Code> and{' '}
          <Code>NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY</Code> in <Code>.env.local</Code>, then
          reload.
        </EmptyState>
      </Shell>
    )
  }

  if (timeline.length === 0) {
    return (
      <Shell>
        <EmptyState title="No snapshot periods yet">
          Data health is measured against imported snapshots, and there are none.{' '}
          <Link href="/import" className="font-semibold text-primary hover:underline">
            Import a snapshot
          </Link>
          .
        </EmptyState>
      </Shell>
    )
  }

  const loaded = timeline.filter((m) => m.state === 'loaded')
  const lost = timeline.filter((m) => m.state === 'unavailable')
  const runs = lostRuns(timeline)
  const latestLabel = loaded[loaded.length - 1]?.label ?? null

  // All three strip rows share this grid so the rail and captions stay aligned
  // with their months. The 72px floor matters: the calendar gains a column every
  // month forever, and with minmax(0, 1fr) the cells would silently crush to
  // unreadable slivers a few years in. With a floor, the strip scrolls instead.
  const grid: CSSProperties = {
    gridTemplateColumns: `repeat(${timeline.length}, minmax(72px, 1fr))`,
  }

  return (
    <Shell>
      {/* ---------------------------------------------------------------
          1. STILL RECOVERABLE — the only thing on the page allowed to
          shout, because it is the only thing anyone can still fix.
          --------------------------------------------------------------- */}
      {overdue.length > 0 && (
        <Card className="mb-6 border-danger/30 p-5 shadow-card">
          <div className="flex flex-wrap items-start justify-between gap-5">
            <div className="flex gap-4">
              <span
                className="wk-amber flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-danger"
                aria-hidden
              >
                <WarnIcon />
              </span>

              <div>
                <h2 className="text-base font-semibold text-danger">
                  {overdue.length === 1
                    ? '1 month is overdue and can still be saved'
                    : `${overdue.length} months are overdue and can still be saved`}
                </h2>
                <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">
                  These months are due and have not been imported. The old system does not
                  retain history, so every day this sits here is a day closer to the file
                  being unavailable —{' '}
                  <strong className="font-semibold text-ink">
                    which is exactly how Jan-26 to May-26 were lost.
                  </strong>
                </p>
                <ul className="mt-3.5 flex flex-wrap gap-2">
                  {overdue.map((o) => (
                    <li
                      key={o.period_month}
                      className="tnum inline-flex items-center rounded-pill border border-danger/25 bg-danger/5 px-3 py-1 text-xs font-semibold text-danger"
                    >
                      {o.label} · {num(o.days_overdue)}{' '}
                      {o.days_overdue === 1 ? 'day' : 'days'} overdue
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {/* bg-primary, not bg-danger: in dark mode --wk-danger is #F07A7A and
                white on it fails WCAG. The deep green is the app's action colour and
                is AA on both surfaces. The card already carries the urgency; the
                button only has to be clickable. */}
            <Link
              href="/import"
              className="inline-flex h-10 shrink-0 items-center rounded-pill bg-primary px-5 text-sm font-semibold text-primary-fg shadow-brand transition-colors hover:bg-primary-hover"
            >
              Import now
            </Link>
          </div>
        </Card>
      )}

      {/* ---------------------------------------------------------------
          2. THE VITALS
          --------------------------------------------------------------- */}
      <SectionHead
        title="The vitals"
        sub="What this system holds, in one line. These are the figures every other page is built on."
      />

      {healthError ? (
        <SectionError what="the health summary" message={healthError} className="mb-10" />
      ) : !health ? (
        <Card className="mb-10 p-5">
          <p className="text-sm text-muted">
            <span className="font-semibold text-ink">No health summary is available.</span> The
            check ran and returned nothing, which is not the same as returning zeros. Nothing
            below should be read as a clean bill of health.
          </p>
        </Card>
      ) : (
        <div className="mb-10 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat
            label="Latest month"
            value={latestLabel ?? (health.latest_month ? date(health.latest_month) : '—')}
            hint="The most recent snapshot loaded"
            iconTone="mint"
            icon={<PulseGlyph />}
          />
          <Stat
            label="Months loaded"
            value={num(health.months_loaded)}
            hint={`${num(health.snapshot_rows)} snapshot rows in total`}
            tone="good"
            iconTone="mint"
            icon={<StackGlyph />}
          />
          {/* tone="warn", never "bad". Five lost months is a permanent, settled
              fact — not an alarm anyone can still act on. The overdue card above
              is where the red belongs, because that one is still fixable. */}
          <Stat
            label="Months permanently lost"
            value={num(health.months_lost)}
            hint="No data exists — not recoverable"
            tone={health.months_lost > 0 ? 'warn' : 'good'}
            iconTone="amber"
            icon={<GapGlyph />}
          />
          <Stat
            label="Months overdue"
            value={num(health.months_overdue)}
            hint={
              health.months_overdue === 0
                ? 'Nothing outstanding'
                : 'Import before these are lost too'
            }
            tone={health.months_overdue === 0 ? 'good' : 'bad'}
            iconTone="amber"
            icon={<ClockGlyph />}
          />
          <Stat
            label="People"
            value={num(health.people)}
            hint={
              health.people_bad_nric > 0 ? (
                <>
                  <span className="font-medium text-ink">{num(health.people_bad_nric)}</span> with
                  an NRIC that could not be parsed
                </>
              ) : (
                'Every NRIC parsed cleanly'
              )
            }
            iconTone="sky"
            icon={<PeopleGlyph />}
          />
          <Stat
            label="Memberships"
            value={num(health.memberships)}
            hint="A rejoiner legitimately has more than one"
            iconTone="sky"
            icon={<CardGlyph />}
          />
          <Stat
            label="Snapshot rows"
            value={num(health.snapshot_rows)}
            hint="One membership, restated once per month"
            iconTone="lilac"
            icon={<RowsGlyph />}
          />
          {/* tone bad if > 0 — a rejected row is a row we REFUSED to guess at, and
              it is sitting in quarantine waiting for a human. */}
          <Stat
            label="Rejected rows"
            value={num(health.rejected_rows_all_time)}
            hint={
              health.rejected_rows_all_time > 0
                ? 'Quarantined, never guessed at — review them'
                : 'Nothing has been quarantined'
            }
            tone={health.rejected_rows_all_time > 0 ? 'bad' : 'good'}
            iconTone="lilac"
            icon={<RejectGlyph />}
          />
        </div>
      )}

      {/* ---------------------------------------------------------------
          3. COMPLETENESS — the strip. The centrepiece.
          --------------------------------------------------------------- */}
      <SectionHead
        title="Completeness"
        sub="Every month the community has existed, and what we hold for it."
      />

      <Card className="mb-6 p-5 shadow-card sm:p-6">
        <div className="mb-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
          {/* The heading above is "Completeness" by deliberate choice — the obvious
              word for this section is on the prohibited-vocabulary list, even in
              its innocent data sense. Do not "fix" this back. */}
          <p className="text-xs text-muted">
            Oldest to newest. A lost month carries no number, because no measurement was taken.
          </p>

          {/* A 12px swatch has no content but its colour, so unlike the tiles it
              cannot lean on the words inside it — each one has to clear 3:1
              against the card on its own. At the alphas these started on
              (/35, /50, /70) they were 1.73:1, 2.50:1 and 2.96:1. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
            <LegendKey>
              <span className="h-3 w-3 rounded-sm bg-nav-active-bg ring-1 ring-inset ring-nav-active-fg" />
              Loaded
            </LegendKey>
            <LegendKey>
              <span className="relative h-3 w-3 overflow-hidden rounded-sm border border-dashed border-danger/70 text-muted">
                <span className="absolute inset-0 opacity-40" style={HATCH} aria-hidden />
              </span>
              Permanently lost
            </LegendKey>
            <LegendKey>
              <span className="h-3 w-3 rounded-sm border-2 border-dashed border-warning" />
              Due, not imported
            </LegendKey>
          </div>
        </div>

        <div className="overflow-x-auto pb-1">
          <div className="min-w-[820px]">
            {/* Month cells */}
            <ol className="grid gap-2" style={grid}>
              {timeline.map((m) => (
                <li key={m.period_month}>
                  <MonthTile month={m} />
                </li>
              ))}
            </ol>

            {/* The series rail. Solid where we have data; BROKEN across the hole.
                This is the same rule every chart in the app must follow: never
                draw a line across a month that does not exist. */}
            <div className="mt-3 grid gap-2" style={grid} aria-hidden>
              {timeline.map((m) => (
                <div key={m.period_month} className="flex h-1 items-center">
                  {m.state === 'loaded' ? (
                    <span className="h-[3px] w-full rounded-pill bg-primary" />
                  ) : (
                    // border-muted, not border-ink-300. The ink ramp is a set of
                    // FIXED hexes that do not flip with the theme, and ink-300 is
                    // 1.91:1 on white — the single most important mark on this page
                    // (the break in the series) was all but invisible in light mode.
                    // border-muted is 4.97:1 light / 7.67:1 dark.
                    <span className="h-0 w-full border-t border-dashed border-muted" />
                  )}
                </div>
              ))}
            </div>

            {/* Caption spanning exactly the width of the hole. */}
            {runs.map((run) => (
              <div key={run.start} className="mt-3 grid gap-2" style={grid}>
                <div
                  className="rounded-lg border border-dashed border-danger/30 bg-danger/[0.04] px-3 py-2 text-center"
                  style={{ gridColumn: `${run.start + 1} / span ${run.length}` }}
                >
                  <p className="tnum text-xs font-semibold leading-snug text-danger">
                    {timeline[run.start].label} – {timeline[run.start + run.length - 1].label} ·{' '}
                    {num(run.length)}-month hole
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-muted">
                    No data exists. Not zero members — no measurement at all.
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </Card>

      {/* The month-by-month table */}
      <Card className="mb-6 overflow-hidden">
        <div className="border-b border-line px-5 py-4">
          <h3 className="text-sm font-semibold text-ink">Month by month</h3>
        </div>
        <Table>
          <thead className="bg-surface-alt">
            <tr>
              <Th>Month</Th>
              <Th>State</Th>
              <Th numeric>Rows</Th>
              <Th>Retrieved on</Th>
              <Th>Note</Th>
            </tr>
          </thead>
          <tbody>
            {timeline.map((m) => (
              <tr
                key={m.period_month}
                className={
                  m.state === 'unavailable'
                    ? 'bg-danger/[0.03]'
                    : 'transition-colors hover:bg-surface-alt'
                }
              >
                <Td className="font-medium text-ink">{m.label}</Td>
                <Td>
                  <Badge tone={STATE_TONE[m.state]}>{STATE_LABEL[m.state]}</Badge>
                </Td>

                {/* A lost month has no row count, and must never be rendered as 0. */}
                <Td numeric>
                  {m.state === 'loaded' ? (
                    <span className="font-medium text-ink">{num(m.row_count)}</span>
                  ) : (
                    // text-muted, not text-faint: this em-dash is the ONLY thing
                    // saying "no measurement" in this column, and text-faint on the
                    // danger-tinted lost row is 2.98:1.
                    <span className="text-muted" title="No measurement exists for this month">
                      —
                    </span>
                  )}
                </Td>

                <Td className="whitespace-nowrap text-muted">{date(m.retrieved_at)}</Td>

                <Td className="max-w-md text-muted">
                  {m.note ??
                    (m.state === 'expected'
                      ? 'Due. Import the snapshot before the source system rolls it off.'
                      : '—')}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>

      {/* The explainer. Plain language, no euphemism. */}
      <Card className="mb-10 p-6 sm:p-7">
        <h3 className="text-sm font-semibold text-ink">
          About the {lost.length > 0 ? `${num(lost.length)}-month` : ''} gap
        </h3>

        <div className="mt-5 grid gap-7 md:grid-cols-3">
          <section>
            {/* text-primary, not text-brand-700: brand-700 is a fixed hex and does not
                flip with the theme, so it would vanish into the dark mint tile. */}
            <div className="wk-mint mb-3 flex h-9 w-9 items-center justify-center rounded-lg text-primary">
              <ClockIcon />
            </div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Why the gap exists
            </h4>
            <div className="wk-prose mt-2">
              <p>
                The member file is downloaded by hand, once a month. Between January and May
                2026 that download window was missed. The old system only ever shows the member
                base <em>as it is today</em> — it does not log historical snapshots, so there is
                nothing to go back and fetch.{' '}
                <strong>Those five months cannot be recovered.</strong> This is settled fact,
                not an outstanding task.
              </p>
            </div>
          </section>

          <section>
            <div className="wk-sky mb-3 flex h-9 w-9 items-center justify-center rounded-lg text-info">
              <BreakIcon />
            </div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              What it means for reporting
            </h4>
            <div className="wk-prose mt-2">
              <p>
                Any trend from Dec-25 to Jun-26 has a five-month hole in the middle. Charts must{' '}
                <strong>break the line</strong> across the gap rather than interpolate: a
                straight line drawn from Dec-25 to Jun-26 would assert smooth, steady growth we
                cannot evidence. We do not know what happened in between — members may have
                joined, left and rejoined invisibly. Treat movement across the gap as unmeasured,
                never as zero.
              </p>
            </div>
          </section>

          <section>
            <div className="wk-lilac mb-3 flex h-9 w-9 items-center justify-center rounded-lg text-series-5">
              <ShieldIcon />
            </div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              What prevents a repeat
            </h4>
            <div className="wk-prose mt-2">
              <p>
                The moment a month goes unimported it appears in{' '}
                <Code>mart.v_import_overdue</Code>, which drives a red banner across{' '}
                <strong>every screen</strong> in this app until the snapshot is loaded. A missed
                month can no longer be quiet — that silence is precisely what cost us Jan-26 to
                May-26.
              </p>
            </div>
          </section>
        </div>
      </Card>

      {/* ---------------------------------------------------------------
          4. MOVEMENT — the anomaly detector. The most valuable thing here.
          --------------------------------------------------------------- */}
      <SectionHead
        title="Movement and anomalies"
        sub="A month can be perfectly well-formed and still be wrong. Only the comparison reveals it."
      />
      <Movement rows={movement} error={movementError} />

      {/* ---------------------------------------------------------------
          5. QUALITY — what had to be repaired to load the month at all.
          --------------------------------------------------------------- */}
      <SectionHead
        title="What the pipeline had to repair"
        sub="A repaired row used to look identical to a clean one. Here it does not."
      />
      <Quality rows={quality} error={qualityError} />

      {/* ---------------------------------------------------------------
          6. THE RULES. The direct answer to "does this thing clean data?"
          --------------------------------------------------------------- */}
      <SectionHead
        title="The cleaning rules"
        sub="Every rule the import pipeline applies, read from the database that applies them."
      />
      <Rules rows={rules} error={rulesError} />
    </Shell>
  )
}

/* =================================================================
   MOVEMENT
   ================================================================= */

function Movement({ rows, error }: { rows: MovementRow[]; error: string | null }) {
  if (error) {
    return <SectionError what="the anomaly check" message={error} className="mb-10" />
  }

  if (rows.length === 0) {
    return (
      <Card className="mb-10 p-5">
        <p className="text-sm text-muted">
          There is nothing to compare yet — the anomaly check needs at least one loaded month.
        </p>
      </Card>
    )
  }

  const flagged = rows.filter((r) => r.needs_review === true)
  const gapRows = rows.filter((r) => r.spans_gap === true)

  // The single most important sentence on this page is generated from the data,
  // not typed in. If the numbers change, the sentence changes with them — a
  // hardcoded "689 → 12" would become a lie the first time the view was refreshed.
  const exemptCollapse = flagged.find(
    (r) => r.d_fee_exempt != null && r.d_fee_exempt < 0 && r.pct_fee_exempt != null,
  )
  const exemptBefore =
    exemptCollapse && exemptCollapse.d_fee_exempt != null
      ? exemptCollapse.fee_exempt - exemptCollapse.d_fee_exempt
      : null

  /**
   * How far apart the two observations actually are, when the flagged month sits
   * across the hole. monthsMissingBetween() is EXCLUSIVE of both ends, so Dec-25 →
   * Jun-26 gives 5 missing months and the two readings are 6 months apart. Derived,
   * never typed in: if a month is imported into the hole this shrinks by itself.
   */
  const exemptSpansGap = exemptCollapse?.spans_gap === true
  const exemptMonthsApart =
    exemptCollapse && exemptSpansGap && exemptCollapse.prev_period_month
      ? monthsMissingBetween(exemptCollapse.prev_period_month, exemptCollapse.period_month) + 1
      : 0

  return (
    <>
      <div className="wk-prose mb-5 max-w-3xl">
        {/* ⚠️ 20 / 50 / 30 are the ONLY numbers on this page that are typed rather
            than read. The view does not publish its own thresholds, so this
            sentence is documentation of mart.v_period_movement and can fall out of
            step with it. The VERDICT is never re-derived here — it is `needs_review`
            straight from the view — so a drift makes this paragraph wrong, never the
            flag. If the view's thresholds are ever changed, change this sentence. */}
        <p>
          Nothing in the previous sections would catch a month that quietly lost half its
          members. Every row would parse, every NRIC would be valid, every total would add up —
          and the number would still be wrong. The only thing that reveals it is a{' '}
          <strong>comparison against the previous loaded month</strong>. A month is flagged{' '}
          <strong>Needs review</strong> when Active swings by more than <strong>20%</strong>, the
          fee-exempt cohort by more than <strong>50%</strong>, or the Sharing Account pool by more
          than <strong>30%</strong>. The test itself is <em>run</em> in the database, by{' '}
          <Code>mart.v_period_movement</Code>: this page never re-derives it, and the Verdict
          column below is that view&rsquo;s own answer, not a second opinion computed here.
        </p>

        {gapRows.length > 0 && (
          <p>
            <strong>
              Read the deltas for {joinLabels(gapRows.map((r) => r.label))} with care.
            </strong>{' '}
            {gapRows.length === 1 ? 'That month sits' : 'Those months sit'} on the far side of the
            permanent hole, so the previous <em>loaded</em> month is not the previous{' '}
            <em>calendar</em> month.{' '}
            <strong>These are not month-on-month changes.</strong> They span the gap, and there is
            no way to know how much of the move happened when. Every such row is marked below.
          </p>
        )}

        {/* ⚠️ THE CAVEAT IS INLINE, NOT ADJACENT. This paragraph prints the −98.3%
            itself, so it has to carry the gap statement itself — a warning in the
            paragraph ABOVE is not a warning on the figure. Left uncaveated, "fell
            from 689 to 12" reads as a single month's move, which is the exact
            fabrication spans_gap exists to prevent. Whether that clause appears is
            driven by the DATA (r.spans_gap), never assumed. */}
        {exemptCollapse && exemptBefore != null && (
          <p>
            <strong>{exemptCollapse.label} is flagged, and the flag is correct.</strong> The
            fee-exempt cohort stood at <strong>{num(exemptBefore)}</strong> members in{' '}
            {exemptCollapse.prev_label ?? 'the previous loaded month'}, and at{' '}
            <strong>{num(exemptCollapse.fee_exempt)}</strong> in {exemptCollapse.label} (
            <strong>{signedPct(exemptCollapse.pct_fee_exempt)}</strong>).{' '}
            {exemptSpansGap ? (
              <>
                <strong>
                  Those are two observations{' '}
                  {exemptMonthsApart > 1
                    ? `${num(exemptMonthsApart)} months apart`
                    : 'either side of the permanent hole'}
                  , not a month-on-month fall
                </strong>{' '}
                — the collapse happened somewhere inside the gap, and nothing records when.{' '}
              </>
            ) : null}
            It is a <strong>real, verified business event</strong> — an entire fee-exempt cohort
            collapsed — <strong>not a data error</strong>. Nobody noticed, because every single row
            in the file was well-formed. It is also{' '}
            <em>exactly the shape a broken import would take</em>, and that is the point: the
            system cannot tell the two apart, so it refuses to decide, and shows you instead.
          </p>
        )}
      </div>

      <Card className="mb-10 overflow-hidden">
        <Table>
          <thead className="bg-surface-alt">
            <tr>
              <Th>Month</Th>
              <Th>Compared with</Th>
              {/* Records was fetched and never shown. A month that quietly loses
                  8,000 rows is the most obvious broken import there is, and this
                  is the only column that would reveal it. */}
              <Th numeric>Records</Th>
              <Th numeric>Active</Th>
              <Th numeric>Fee-exempt</Th>
              <Th numeric>Sharing Account pool</Th>
              <Th>Verdict</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const review = r.needs_review === true
              const spans = r.spans_gap === true
              const missing =
                spans && r.prev_period_month
                  ? monthsMissingBetween(r.prev_period_month, r.period_month)
                  : 0

              return (
                <tr
                  key={r.period_id}
                  className={
                    review
                      ? 'bg-warning/[0.05]'
                      : 'transition-colors hover:bg-surface-alt'
                  }
                >
                  <Td className="whitespace-nowrap font-medium text-ink">{r.label}</Td>

                  <Td>
                    {r.prev_label == null ? (
                      <span className="text-muted">
                        Nothing — this is the first snapshot
                      </span>
                    ) : (
                      <div className="flex flex-col items-start gap-1.5">
                        <span className="text-muted">{r.prev_label}</span>
                        {/* ⚠️ LOAD-BEARING. Without this chip, −98.3% reads as a
                            monthly move, which it is not. Never remove it. */}
                        {spans && (
                          <Badge tone="risk">
                            spans the {missing > 0 ? `${num(missing)}-month ` : ''}gap · not a
                            monthly change
                          </Badge>
                        )}
                      </div>
                    )}
                  </Td>

                  {/* No pct: mart.v_period_movement publishes no pct_records, and
                      computing one here would be a second copy of a threshold that
                      is supposed to live only in the database. Move renders the
                      count and the delta, and omits the percentage when it is null. */}
                  <Td numeric>
                    <Move
                      value={num(r.records)}
                      delta={signedNum(r.d_records)}
                      pct={null}
                      first={r.prev_label == null}
                    />
                  </Td>
                  <Td numeric>
                    <Move
                      value={num(r.active)}
                      delta={signedNum(r.d_active)}
                      pct={r.pct_active}
                      first={r.prev_label == null}
                    />
                  </Td>
                  <Td numeric>
                    <Move
                      value={num(r.fee_exempt)}
                      delta={signedNum(r.d_fee_exempt)}
                      pct={r.pct_fee_exempt}
                      first={r.prev_label == null}
                    />
                  </Td>
                  <Td numeric>
                    <Move
                      value={money(r.pool)}
                      delta={signedMoney(r.d_pool)}
                      pct={r.pct_pool}
                      first={r.prev_label == null}
                    />
                  </Td>

                  <Td>
                    {review ? (
                      <Badge tone="terminal">Needs review</Badge>
                    ) : r.prev_label == null ? (
                      <Badge tone="neutral">Baseline</Badge>
                    ) : (
                      <Badge tone="active">Within tolerance</Badge>
                    )}
                  </Td>
                </tr>
              )
            })}
          </tbody>
        </Table>

        <div className="border-t border-line-soft bg-surface-alt px-5 py-3">
          <p className="text-xs leading-relaxed text-muted">
            “Needs review” does not mean “wrong”. It means{' '}
            <span className="font-medium text-ink">a human has to look</span> — the system will
            not decide, on its own, whether a large move is a business event or a broken file.
          </p>
        </div>
      </Card>
    </>
  )
}

/**
 * A figure, its change, and the percentage — stacked.
 *
 * NO colour semantics on the delta. Down is not universally bad here (a fall in
 * terminal memberships is good news, a fall in Active is not) and colouring the
 * sign would quietly editorialise. The row tint and the Needs-review badge carry
 * the alarm, and they are driven by the DATABASE's thresholds, not by a second
 * copy of them written in JS.
 */
function Move({
  value,
  delta,
  pct,
  first,
}: {
  value: string
  delta: string
  pct: number | null
  first: boolean
}) {
  const p = signedPct(pct)
  return (
    <div className="flex flex-col items-end">
      <span className="font-medium text-ink">{value}</span>
      {first ? (
        <span className="mt-0.5 text-xs text-muted">baseline</span>
      ) : (
        <span className="mt-0.5 text-xs text-muted">
          {delta}
          {p && (
            <>
              {' · '}
              <span className="font-semibold text-ink">{p}</span>
            </>
          )}
        </span>
      )}
    </div>
  )
}

/* =================================================================
   QUALITY
   ================================================================= */

function Quality({ rows, error }: { rows: QualityRow[]; error: string | null }) {
  if (error) {
    return <SectionError what="the data quality check" message={error} className="mb-10" />
  }

  const loaded = rows.filter((r) => r.state === 'loaded')

  if (loaded.length === 0) {
    return (
      <Card className="mb-10 p-5">
        <p className="text-sm text-muted">No loaded month has been checked for quality yet.</p>
      </Card>
    )
  }

  // The placeholder-contact trend is the live example of why this table exists, so
  // build the sentence from the data rather than typing the numbers in.
  const contactTrend = loaded.map((r) => r.placeholder_contact)
  const contactRising =
    contactTrend.length >= 2 && contactTrend[contactTrend.length - 1] > contactTrend[0]

  return (
    <>
      <div className="wk-prose mb-5 max-w-3xl">
        <p>
          The pipeline <strong>repairs a great deal</strong> before a single row reaches a report:
          NRICs whose leading zeros a spreadsheet ate, two different date formats in one column,
          end dates hidden inside a start-date field. Those repairs are correct — but until now
          they were <strong>invisible</strong>. A row that had been silently fixed looked exactly
          like a row that was always clean, which is fine right up until the day a repair is
          wrong.
        </p>
        <p>
          These columns make the repair visible. Read them as a{' '}
          <strong>trend, not as a score</strong>: the absolute numbers matter far less than the
          direction. <strong>A jump in any column is the earliest signal we get</strong> that the
          upstream export has degraded again — and it arrives{' '}
          <em>before</em> anyone builds a board slide on the month.
        </p>
        {contactRising && (
          <p>
            The live example is already here. Placeholder contact numbers — the single fake number{' '}
            <Code>60160000000</Code>, standing in for a real one — have gone{' '}
            <strong>{contactTrend.map((n) => num(n)).join(' → ')}</strong> across the months we
            hold. That is not a parsing failure; every one of those rows loaded cleanly. It is the
            source data getting worse, in a way no single row could ever reveal.
          </p>
        )}
      </div>

      <Card className="mb-10 overflow-hidden">
        <Table>
          <thead className="bg-surface-alt">
            <tr>
              <Th>Month</Th>
              <Th numeric>Rows loaded</Th>
              <Th numeric>NRIC repaired</Th>
              <Th numeric>NRIC unparseable</Th>
              {/* Was fetched from mart.v_data_quality and then never rendered — a
                  quality signal the module read and dropped on the floor. A row with
                  no birth date silently drops out of every age-based figure. */}
              <Th numeric>Birth date missing</Th>
              <Th numeric>Placeholder contact</Th>
              <Th numeric>Test accounts</Th>
              <Th numeric>Paying, empty account</Th>
              <Th numeric>Negative balance</Th>
              <Th numeric>Implausible age</Th>
            </tr>
          </thead>
          <tbody>
            {loaded.map((r) => (
              <tr key={r.period_id} className="transition-colors hover:bg-surface-alt">
                <Td className="whitespace-nowrap font-medium text-ink">{r.label}</Td>
                <Td numeric className="font-medium text-ink">
                  {num(r.rows_loaded)}
                </Td>
                <QCell n={r.nric_repaired} />
                <QCell n={r.nric_unparseable} />
                <QCell n={r.birth_date_missing} />
                <QCell n={r.placeholder_contact} />
                <QCell n={r.test_accounts} />
                <QCell n={r.paying_but_empty_account} />
                <QCell n={r.negative_balance} />
                <QCell n={r.implausible_age} />
              </tr>
            ))}
          </tbody>
        </Table>

        <div className="border-t border-line-soft bg-surface-alt px-5 py-3">
          <p className="text-xs leading-relaxed text-muted">
            <span className="font-medium text-ink">Repaired</span> rows are IN the reports — a rule
            proved the fix.{' '}
            <span className="font-medium text-ink">Unparseable</span> rows are NOT — they are
            quarantined rather than guessed at.{' '}
            <span className="font-medium text-ink">Test accounts</span> are excluded from every
            figure in this app, in the database, so they cannot leak back in.
          </p>
        </div>
      </Card>
    </>
  )
}

/**
 * A zero here is a real, positive result — "we looked, and found none" — so it is
 * shown as a figure and not hidden. It is only dimmed relative to a non-zero count,
 * which is the thing that deserves the eye.
 */
function QCell({ n }: { n: number }) {
  return (
    <Td numeric>
      {n === 0 ? (
        <span className="text-muted">0</span>
      ) : (
        <span className="font-medium text-ink">{num(n)}</span>
      )}
    </Td>
  )
}

/* =================================================================
   THE CLEANING RULES
   ================================================================= */

function Rules({ rows, error }: { rows: CleaningRule[]; error: string | null }) {
  if (error) {
    return <SectionError what="the cleaning rule book" message={error} />
  }

  if (rows.length === 0) {
    return (
      <Card className="p-5">
        <p className="text-sm text-muted">
          No cleaning rules are recorded. That is not the same as “the pipeline does no cleaning”
          — it means this page cannot tell you what it does, and you should not assume.
        </p>
      </Card>
    )
  }

  // Group by action, hardest first, and NEVER drop a rule whose action this page
  // does not recognise — an unknown rule is precisely the thing you need to see.
  const groups = new Map<string, CleaningRule[]>()
  for (const r of rows) {
    const list = groups.get(r.action)
    if (list) list.push(r)
    else groups.set(r.action, [r])
  }
  const ordered: string[] = [
    ...ACTION_ORDER.filter((a) => groups.has(a)),
    ...[...groups.keys()].filter((a) => !isRuleAction(a)),
  ]

  return (
    <>
      <div className="wk-prose mb-6 max-w-3xl">
        <p>
          <strong>Yes — {num(rows.length)} of them, and this is the list.</strong> It is not
          documentation: it is read live from <Code>core.cleaning_rule</Code>, the same table the
          import pipeline is built against, so what this page says and what the system does cannot
          drift apart.
        </p>
        <p>
          One design decision runs through all of them.{' '}
          <strong>The system never silently guesses.</strong> A row it can prove how to fix is{' '}
          <strong>repaired</strong>, and the repair is counted in the table above. A row it cannot
          prove how to fix is <strong>quarantined and shown to you</strong> — never mapped to the
          nearest plausible value, never dropped, never averaged away. And if the file itself
          changes shape, the import is <strong>blocked outright</strong> rather than loaded into
          the wrong columns.{' '}
          <em>
            A new problem in next month’s batch therefore has nowhere quiet to go: it is fixed by a
            rule we can name, or it is put in front of a human.
          </em>{' '}
          It cannot end up as a wrong number in a board report without someone having seen it
          first.
        </p>
      </div>

      <div className="space-y-5">
        {ordered.map((action) => {
          const meta = isRuleAction(action) ? ACTION_META[action] : UNKNOWN_META
          const list = groups.get(action) ?? []

          return (
            <Card key={action} className="overflow-hidden">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-5 py-4">
                <Badge tone={meta.tone}>{meta.verb}</Badge>
                <span className="tnum text-sm font-semibold text-ink">
                  {num(list.length)} {list.length === 1 ? 'rule' : 'rules'}
                </span>
                <span className="text-sm text-muted">{meta.blurb}</span>
              </div>

              <ul className="divide-y divide-line-soft">
                {list.map((r) => (
                  <li key={r.rule_id}>
                    <details className="group">
                      {/* The TITLE and the ACTION are both readable without opening
                          anything — the action from the group header above, the
                          title here. Only the WHY is folded away. */}
                      <summary className="flex cursor-pointer list-none items-start gap-3 px-5 py-4 transition-colors hover:bg-surface-alt [&::-webkit-details-marker]:hidden">
                        <span
                          aria-hidden
                          className="mt-1 shrink-0 text-muted transition-transform group-open:rotate-90"
                        >
                          <ChevronIcon />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-semibold text-ink">{r.title}</span>
                          <span className="mt-1 block text-sm leading-relaxed text-muted">
                            {r.what}
                          </span>
                        </span>
                        <span className="mt-0.5 hidden shrink-0 text-xs text-muted sm:block">
                          Why
                        </span>
                      </summary>

                      <div className="border-t border-line-soft bg-surface-sunk px-5 py-4 pl-[3.25rem]">
                        <p className="text-[0.6875rem] font-semibold uppercase tracking-wider text-muted">
                          The defect this rule was written for
                        </p>
                        <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-ink">
                          {r.why}
                        </p>
                        <p className="mt-2 font-mono text-[11px] text-muted">{r.code}</p>
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            </Card>
          )
        })}
      </div>
    </>
  )
}

/* =================================================================
   Shell + shared bits
   ================================================================= */

function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <PageHeader
        title="Data Health"
        subtitle="Whether the numbers in this system can be trusted: what is loaded, what is missing, what was repaired, and what looks wrong."
      />
      {children}
    </>
  )
}

function SectionHead({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="mb-4">
      <h2 className="text-xl font-semibold tracking-tight text-primary">{title}</h2>
      <p className="mt-1 max-w-3xl text-sm text-muted">{sub}</p>
    </div>
  )
}

/**
 * A section that could not read its data says so, in place, and does NOT render an
 * empty table. An empty table on a trust page reads as "nothing is wrong", which is
 * the exact opposite of what a failed query means.
 */
function SectionError({
  what,
  message,
  className = '',
}: {
  what: string
  message: string
  className?: string
}) {
  return (
    <Card className={`border-danger/30 p-5 ${className}`}>
      <div className="flex gap-4">
        {/* NOT <IconTile tone="amber">: it hardcodes text-warning, and adding
            text-danger on top of it is a coin-flip decided by stylesheet order,
            not by class order. Same wash, one text colour, no collision. */}
        <span
          className="wk-amber flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-danger"
          aria-hidden
        >
          <WarnIcon />
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-danger">Could not run {what}</h3>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted">
            This section has no result to show.{' '}
            <strong className="font-semibold text-ink">
              That is not the same as “nothing is wrong”
            </strong>{' '}
            — the check did not run, so nothing here has been cleared.
          </p>
          <p className="mt-2.5 overflow-x-auto rounded-md border border-danger/25 bg-danger/5 px-3 py-2 font-mono text-xs text-danger">
            {message}
          </p>
        </div>
      </div>
    </Card>
  )
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-md bg-surface-alt px-1.5 py-0.5 font-mono text-xs text-ink">
      {children}
    </code>
  )
}

function LegendKey({ children }: { children: ReactNode }) {
  return <span className="flex items-center gap-1.5">{children}</span>
}

/**
 * ONE MONTH.
 *
 * Three states, three shapes — and only one of them is allowed to show a number.
 * The lost tile is hatched, sunken and numberless on purpose: a "0" here would be a
 * measurement, and no measurement was ever taken. It has to look like a hole in the
 * strip, because that is what it is.
 */
function MonthTile({ month }: { month: TimelineRow }) {
  const base =
    'flex min-h-[92px] flex-col items-center justify-center rounded-lg px-2 py-3 text-center transition-transform'

  if (month.state === 'loaded') {
    return (
      <div
        className={`${base} bg-nav-active-bg text-nav-active-fg ring-1 ring-inset ring-nav-active-fg/20 hover:-translate-y-0.5`}
        title={`Loaded — ${num(month.row_count)} snapshot rows`}
      >
        {/* No opacity-* on any of these three lines. opacity is a CONTRAST
            MULTIPLIER: nav-active-fg is 6.29:1 on the mint fill, but at
            opacity-70 it composites down to 3.34:1 and fails AA. The hierarchy
            here is carried by size and weight, which cost nothing. */}
        <div className="text-[11px] font-semibold">{month.label}</div>
        <div className="tnum mt-1.5 text-lg font-semibold leading-none">
          {num(month.row_count)}
        </div>
        <div className="mt-1.5 text-[10px] font-medium uppercase tracking-wide">rows</div>
      </div>
    )
  }

  if (month.state === 'unavailable') {
    // A hole, not a value. Hatched, sunken, and carrying no number at all.
    return (
      <div
        className={`${base} relative overflow-hidden border border-dashed border-danger/70 bg-surface-sunk text-danger`}
        title="Permanently lost — no data exists for this month"
      >
        {/* The hatch is NEUTRAL (text-muted), not danger. HATCH paints in
            currentColor, so inheriting text-danger would tint every stripe the
            same hue as the words sitting on top of them — and the text has to
            clear 4.5:1 against the DARKEST stripe, not against the tile fill.
            Same-hue hatch capped it at 4.38:1, and every attempt to make the
            texture more visible pushed the text further down. A muted hatch
            decouples the two: the text holds 4.65:1 on the darkest stripe. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 text-muted opacity-[0.15]"
          style={HATCH}
        />
        <div className="relative text-[11px] font-semibold">{month.label}</div>
        <div className="relative mt-1.5 text-sm font-bold leading-none tracking-wider">LOST</div>
        <div className="relative mt-1.5 text-[10px] font-medium uppercase tracking-wide">
          no data
        </div>
      </div>
    )
  }

  // DUE. The wk-amber gradient is an ICON TILE utility and is not a text
  // surface: text-warning (#B45309) on its dark stop is 4.18:1, and the two
  // small lines were composited down to 3.07:1 and 2.84:1 by opacity-80/75.
  // A 5% warning tint keeps the amber wash and holds the text at 4.69:1.
  return (
    <div
      className={`${base} border-2 border-dashed border-warning bg-warning/5 text-warning hover:-translate-y-0.5`}
      title="Due — not yet imported"
    >
      <div className="text-[11px] font-semibold">{month.label}</div>
      <div className="mt-1.5 text-sm font-bold leading-none tracking-wider">DUE</div>
      <div className="mt-1.5 text-[10px] font-medium uppercase tracking-wide">not imported</div>
    </div>
  )
}

/* =================================================================
   Glyphs
   ================================================================= */

function Svg({ children, className = 'h-5 w-5' }: { children: ReactNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      {children}
    </svg>
  )
}

const PulseGlyph = () => (
  <Svg>
    <path d="M2.8 12h3.4l2-6.6 3.4 13.2 2.6-8 1.6 2.2h5" />
  </Svg>
)

const StackGlyph = () => (
  <Svg>
    <path d="M12 3 3.5 7.2 12 11.4l8.5-4.2L12 3Z" />
    <path d="M3.5 12 12 16.2 20.5 12M3.5 16.5 12 20.7l8.5-4.2" />
  </Svg>
)

const GapGlyph = () => (
  <Svg>
    <path d="M3 12h4M17 12h4" />
    <path d="M10 8.5v7M14 8.5v7" strokeDasharray="2 2.5" />
  </Svg>
)

const ClockGlyph = () => (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7v5.2l3.2 1.9" />
  </Svg>
)

const PeopleGlyph = () => (
  <Svg>
    <circle cx="9.5" cy="8" r="3.2" />
    <path d="M3.8 19.2a5.7 5.7 0 0 1 11.4 0" />
    <path d="M16.2 5.2a3.2 3.2 0 0 1 0 5.6M17.5 13.8a5.7 5.7 0 0 1 2.7 5.4" />
  </Svg>
)

const CardGlyph = () => (
  <Svg>
    <rect x="3" y="5.5" width="18" height="13" rx="2.5" />
    <path d="M3 10h18M6.5 14.5h4" />
  </Svg>
)

const RowsGlyph = () => (
  <Svg>
    <rect x="3.2" y="4.5" width="17.6" height="15" rx="2.2" />
    <path d="M3.2 9.5h17.6M3.2 14.5h17.6" />
  </Svg>
)

const RejectGlyph = () => (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="m9 9 6 6M15 9l-6 6" />
  </Svg>
)

function ChevronIcon() {
  return (
    <Svg className="h-4 w-4">
      <path d="m9 6 6 6-6 6" />
    </Svg>
  )
}

function WarnIcon() {
  return (
    <Svg className="h-5 w-5">
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9v4M12 17h.01" />
    </Svg>
  )
}

function ClockIcon() {
  return (
    <Svg className="h-[1.125rem] w-[1.125rem]">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </Svg>
  )
}

/** A line that stops, a gap, then a line that starts again — the gap rule as a mark. */
function BreakIcon() {
  return (
    <Svg className="h-[1.125rem] w-[1.125rem]">
      <path d="M3 15l3-4 2 2" />
      <path d="M16 11l2-3 3 4" />
      <path d="M11 20v.01M13 4v.01M12 12v.01" />
    </Svg>
  )
}

function ShieldIcon() {
  return (
    <Svg className="h-[1.125rem] w-[1.125rem]">
      <path d="M12 3 5 6v5c0 4.4 3 8.5 7 10 4-1.5 7-5.6 7-10V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </Svg>
  )
}

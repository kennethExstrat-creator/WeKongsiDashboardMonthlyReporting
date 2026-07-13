import Link from 'next/link'
import type { ReactNode } from 'react'

import {
  BarChart,
  DonutChart,
  LineChart,
  compact,
  type Series,
  type Slice,
} from '@/components/charts'
import { PeriodPicker } from '@/components/overview/PeriodPicker'
import { StatTile } from '@/components/overview/StatTile'
import { EmptyState } from '@/components/ui'
import { date, money, num, pct } from '@/lib/format'
import { supabaseServer } from '@/lib/supabase/server'

/**
 * THE MEMBER REPORT.
 *
 * This is not a dashboard. It is a written report that happens to be rendered by
 * a database: every chart is EVIDENCE for the sentence directly above it, and no
 * chart appears without a sentence that says, in words, what it shows. A CFO
 * should be able to read it top to bottom and never have to interpret a shape.
 *
 * SCOPE — read this before adding anything back.
 * This page reports on the MEMBER BASE. It does NOT report on the pipeline that
 * loaded it. Data quality, repairs, rejects, the anomaly detector and the snapshot
 * timeline are the Data Health module (/calendar). One quiet line under the KPI
 * row points there, and that line is the whole of this page's data-health surface.
 * Do not put a "repaired rows" figure, a reject count or a "months lost" tile back
 * here: nobody can hold "the business is healthy" and "the pipeline is healthy" in
 * one glance, and blurring the two is exactly how a 689-member cohort collapsed to
 * twelve and went unnoticed for six months.
 *
 * THREE THINGS DRIVE EVERY DECISION BELOW.
 *
 * (1) THE GRAIN. The source is a monthly SNAPSHOT of the entire member base, not
 *     a transaction log. One row = one membership's state in one month, and every
 *     month restates all of them. So "18,070 records" is the size of the file,
 *     not the size of the community that is currently sharing (6,159). Confusing
 *     those two is the single easiest way to publish a wrong ratio, which is why
 *     section 01 exists at all.
 *
 * (2) THE HOLE. Jan-26 … May-26 do not exist and never will — the source keeps no
 *     history and the download window was missed. Every line on this page BREAKS
 *     across them (see `gaps` on the LineChart). A line drawn straight through
 *     would assert five months of smooth growth we cannot evidence.
 *
 * (3) THE READ MODEL'S SECURITY MODE, which differs per view and is load-bearing:
 *       mart.v_member   — a DEFINER view that authorises ITSELF: core.can_read_rows()
 *                         is in its WHERE clause, so a `viewer` (aggregates only,
 *                         never an individual's row) reads ZERO rows from it.
 *       mart.v_timeline — definer rights, no gate. Every signed-in role sees the truth.
 *     A viewer therefore gets a real timeline and an empty member scan. Rendering
 *     that as "0 members / RM0.00" would be a financial page stating a falsehood,
 *     so we detect it and say so instead (see `Snapshot`, kind: 'restricted').
 *
 * Budget: PostgREST caps a page at 1000 rows and kills `authenticated` queries at
 * 8s. Aggregates are disabled on this project (PGRST123), so the month is scanned
 * ONCE by keyset over a narrow, non-PII projection — that single pass yields the
 * counts, the exact Sharing Account total, the fee-exempt cohort, the status mix
 * and the pool split.
 */

export const metadata = { title: 'Member Report — WeKongsi Reporting' }
export const dynamic = 'force-dynamic'

/* =================================================================
   Shape of the world
   ================================================================= */

type PeriodState = 'loaded' | 'unavailable' | 'expected'

type TimelineRow = {
  period_id: number | null
  period_month: string
  label: string
  state: PeriodState
  /** The calendar's own count. NOT RLS-filtered — this is ground truth. */
  row_count: number | null
}

/** The narrow projection we scan. Nothing in it is PII, and nothing in it is unread. */
type MemberRow = {
  membership_id: number
  /** st.code — 'Active', 'Suspended', … (see core.ref_member_status). */
  status: string
  /** st.label — the display name. 'Reactivating (Suspended)', … */
  status_label: string
  is_at_risk: boolean
  /** No membership fee is ever due on this membership — the sentinel, decoded. */
  is_fee_exempt: boolean
  wallet_balance: number | null // the DB column. The UI always says "Sharing Account".
}

type StatusAgg = {
  code: string
  label: string
  count: number
  /** Sharing Account balances recorded against this status, in RM. */
  pool: number
}

type Snapshot =
  | {
      kind: 'ok'
      total: number
      active: number
      activePool: number
      atRisk: number
      feeExempt: number
      pool: number
      statuses: StatusAgg[]
    }
  | { kind: 'restricted'; rowCount: number } // rows exist; this role may not read them
  | { kind: 'too-large'; rowCount: number }
  | { kind: 'error' }

const PAGE_SIZE = 1000 // PostgREST hard cap
const MAX_ROWS = 50_000 // ~3× the largest month we hold. A guard, not a target.
const MAX_PAGES = MAX_ROWS / PAGE_SIZE

/**
 * The two long status labels overflow the horizontal bar chart's 130px label
 * gutter and would be silently clipped. Abbreviate them on the AXIS only — the
 * prose and the pool chart still carry the full label. Footnoted where used.
 */
const AXIS_ABBREV: Record<string, string> = {
  'Reactivating (Suspended)': 'Reactivating (susp.)',
  'Reactivating (Terminated)': 'Reactivating (term.)',
}
const axisLabel = (s: string) => AXIS_ABBREV[s] ?? s

/** Small counts read better spelled out in prose. Everything else stays a figure. */
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const spell = (n: number) => WORDS[n] ?? num(n)

/* =================================================================
   Page
   ================================================================= */

export default async function ReportPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const sp = await searchParams

  // supabaseServer() THROWS on missing env, so this must be guarded.
  let sb: Awaited<ReturnType<typeof supabaseServer>>
  try {
    sb = await supabaseServer()
  } catch {
    return <NotReady reason="not-configured" />
  }

  // One row per month — bounded by the age of the community, never by the member
  // count. 600 is fifty years of calendar and can never hit the PostgREST cap.
  //
  // This is now the ONLY metadata query the report makes. mart.v_data_health is
  // deliberately NOT read here any more — it is the Data Health module's read
  // model. The three period states this report needs (loaded / permanently lost /
  // due but not imported) are already on the timeline spine, and because that
  // spine stops at the current month, `state = 'expected'` IS the overdue set:
  // it is the same predicate mart.v_import_overdue selects on.
  const { data, error } = await sb
    .schema('mart')
    .from('v_timeline')
    .select('period_id, period_month, label, state, row_count')
    .order('period_month', { ascending: true })
    .limit(600)
    .returns<TimelineRow[]>()

  // PostgREST reports failure in `error` and DOES NOT THROW. Left unhandled, a
  // permission or schema fault arrives as an empty array and renders as "nothing
  // imported yet" — a calm, confident lie. Handle it.
  if (error) return <NotReady reason="no-schema" />

  const timeline = data ?? []
  const loaded = timeline.filter(
    (t): t is TimelineRow & { period_id: number } => t.state === 'loaded' && t.period_id != null,
  )

  const generated = date(new Date().toISOString())

  if (loaded.length === 0) {
    return (
      <div className="space-y-8">
        <Hero period={null} generated={generated} periods={[]} />
        <EmptyState title="No snapshot has been imported yet">
          The schema is in place, but there is no monthly snapshot to report on. Import one and this
          page fills itself in.{' '}
          <Link href="/import" className="font-medium text-primary hover:underline">
            Go to Import
          </Link>
          .
        </EmptyState>
      </div>
    )
  }

  // ?period=Jun-26 — the LABEL, so the URL is quotable. A period_id is accepted
  // too, for links from the Explorer. Anything else falls back to the latest
  // loaded month rather than erroring: a bad share-link should still show a report.
  const selected = resolvePeriod(sp.period, loaded) ?? loaded[loaded.length - 1]
  const snap = await summarise(sb, selected.period_id, selected.row_count)

  const lost = timeline.filter((t) => t.state === 'unavailable')
  const pending = timeline.filter((t) => t.state === 'expected')

  /**
   * ONE record count, used everywhere on this page.
   *
   * `selected.row_count` (core.snapshot_period, surfaced by mart.v_timeline) is
   * the size of the FILE. It counts the test accounts that mart.v_member drops
   * with `where not p.is_test`. `snap.total` is the base this page actually
   * reports on, and it is the DENOMINATOR OF EVERY RATIO below.
   *
   * They are not the same number, and both were being printed under the label
   * "member records": the KPI tile carried the file count, while the percentage
   * inside that same tile row — and the "N member records" opening section 01 —
   * were computed against the other one. A ratio whose denominator is not the
   * figure shown beside it is precisely the wrong-ratio failure this page's own
   * header warns about, and it also made the bar chart's footnote ("test
   * accounts are excluded from every figure on this page") false.
   *
   * The file count is a PIPELINE fact; it belongs on Data Health. Here we report
   * the base we can report on, and fall back to the file count only when the
   * member scan could not run at all — in which case `Unavailable` says so in
   * words and quotes the same number.
   */
  const records = snap.kind === 'ok' ? snap.total : selected.row_count

  return (
    <div className="space-y-10 pb-6">
      <Hero
        period={selected.label}
        generated={generated}
        periods={loaded.map((p) => p.label)}
        recordCount={records}
      />

      {/* This page's ENTIRE data-health surface: one line, and a door. */}
      <p className="text-sm text-muted">
        Data quality, repairs and the snapshot timeline are on the{' '}
        <Link href="/calendar" className="font-medium text-primary hover:underline">
          Data Health
        </Link>{' '}
        page.
      </p>

      {/* ============================================================
          THE REPORT BODY

          Capped at 1180px — a DOCUMENT column, not the full 1440px shell.
          The geometry has to be stable, not fluid: the prose runs up to the
          floated figures panel (36% + a 3rem gutter), so the line length is a
          function of this width. Left uncapped, a wide monitor stretches the
          measure to ~89 characters, well past the ~75ch where a line stops being
          comfortable to read and the eye starts losing its place on the return
          sweep. Fixing the column fixes the measure at ~75ch on any screen.
          ============================================================ */}
      <div className="mx-auto w-full max-w-[1180px] space-y-12">
        <StatusMix snap={snap} label={selected.label} />
        <SharingAccountPool snap={snap} label={selected.label} />
        <HistoryAndGap timeline={timeline} loaded={loaded} lost={lost} pending={pending} />
      </div>

      <HowToRead monthsLoaded={loaded.length} label={selected.label} />
    </div>
  )
}

/* =================================================================
   1. HERO
   ================================================================= */

function Hero({
  period,
  generated,
  periods,
  recordCount,
}: {
  /** null before any month is loaded: the report then describes itself, not a month. */
  period: string | null
  generated: string
  periods: string[]
  recordCount?: number | null
}) {
  return (
    <header className="wk-hero overflow-hidden rounded-[var(--wk-radius-xl)] px-8 py-9 shadow-lift sm:px-10">
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="min-w-0">
          {/* White at 90% over the LIGHTEST end of the hero gradient (#0B7C56) is
              4.55:1 — AA. Never take hero text below /90. */}
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-white/90">
            WeKongsi · Medical cost-sharing community
          </p>
          <h1 className="mt-2 text-[2rem] font-semibold leading-tight tracking-tight text-white sm:text-[2.35rem]">
            Member Report
          </h1>

          {/* The subtitle states what this PAGE IS — a written report on the member
              base. It used to state how the PIPELINE was doing (months loaded, months
              lost). That is the Data Health module's sentence to write now, not this
              page's. Do not put an import status back in this line. */}
          <p className="mt-2.5 max-w-[64ch] text-sm leading-relaxed text-white/90">
            {period ? (
              <>
                A written report on the WeKongsi member base, generated from the{' '}
                <span className="tnum font-semibold">{period}</span> snapshot.
              </>
            ) : (
              'A written report on the WeKongsi member base, generated from the monthly snapshot.'
            )}
          </p>

          <p className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-white/90">
            <span>
              {recordCount != null
                ? `${num(recordCount)} member records in this snapshot`
                : 'No snapshot loaded yet'}
            </span>
            <span aria-hidden className="text-white/40">
              ·
            </span>
            <span>Generated {generated}</span>
          </p>
        </div>

        <div className="flex shrink-0 flex-col items-end gap-3">
          {period && periods.length > 0 && <PeriodPicker periods={periods} current={period} />}

          {/* Honest stub. It does nothing, it says so, and it does not pretend to
              download a file. Do not wire this to a fake blob.

              NO translucent fill. `bg-white/15` LIGHTENS the hero behind the
              label, and white text on a lightened green loses contrast rather
              than gaining it: white/90 on white/15-over-#0B7C56 computes to
              3.51:1, and the "Soon" chip on its own white/20 fill to 2.64:1.
              Unfilled, the label sits on the hero itself — white on #0B7C56
              (the gradient's LIGHTEST, i.e. worst, point) is 5.21:1, and
              border-white/70 is 3.39:1 against it. Do not add a fill back. */}
          <button
            type="button"
            disabled
            title="PDF export is not built yet"
            className="inline-flex cursor-not-allowed items-center gap-2 rounded-pill border border-white/70 px-4 py-2 text-sm font-semibold text-white"
          >
            Export PDF
            <span className="rounded-pill border border-white/70 px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wide text-white">
              Soon
            </span>
          </button>
        </div>
      </div>
    </header>
  )
}

/* =================================================================
   2. AT A GLANCE — five BUSINESS facts, and not one pipeline fact
   ================================================================= */


/* =================================================================
   3a. MEMBER BASE AND STATUS MIX
   ================================================================= */

function StatusMix({ snap, label }: { snap: Snapshot; label: string }) {
  if (snap.kind !== 'ok') {
    return (
      <Section n={1} title="The member base and its status mix">
        <Unavailable snap={snap} label={label} />
      </Section>
    )
  }

  const { total, active, atRisk, statuses } = snap
  const inactive = total - active
  const ratio = active > 0 ? total / active : null

  const byCount = [...statuses].sort((a, b) => b.count - a.count)
  const topOther = byCount.find((s) => s.code !== 'Active')

  const series: Series[] = [
    {
      key: 'members',
      label: 'Member records',
      slot: 1,
      data: byCount.map((s) => ({ x: axisLabel(s.label), y: s.count })),
    },
  ]

  return (
    <Section
      n={1}
      title="The member base and its status mix"
      figures={[
        {
          label: 'Active members',
          value: num(active),
          hint: `${pct(active / total)} of all member records — the community that is actually sharing`,
        },
        {
          label: 'Member records',
          value: num(total),
          hint: 'Every membership ever opened, restated in this snapshot',
        },
        {
          label: 'At risk',
          value: num(atRisk),
          hint: 'Suspended or pending payment — most likely to move next',
        },
      ]}
    >
      <p>
        {label} restates the entire member base: <strong>{num(total)} member records</strong>, one
        for every membership the community has ever opened. Only{' '}
        <strong>
          {num(active)} of them ({pct(active / total)})
        </strong>{' '}
        are Active. The other <strong>{num(inactive)}</strong> have ended, are on hold, or were
        never activated — and they do not disappear. Every monthly snapshot restates all of them.
      </p>
      <p>
        This is the first thing to settle before any per-member figure is quoted, because the
        headcount and the paying base are not the same number
        {ratio ? (
          <>
            {' '}
            — they differ by a factor of <strong>{ratio.toFixed(1)}×</strong>. A figure averaged
            over every record and the same figure averaged over the Active base tell two different
            stories, and only one of them is about the members who are currently sharing
          </>
        ) : null}
        .{' '}
        {topOther ? (
          <>
            The largest single group after Active is{' '}
            <strong>
              {topOther.label} ({num(topOther.count)})
            </strong>
            .{' '}
          </>
        ) : null}
        <strong>{num(atRisk)}</strong> memberships are at risk — suspended or pending payment — and
        are the group most likely to move next.
      </p>

      <Evidence>
        <BarChart
          title={`Member records by status — ${label}`}
          subtitle="Every membership in the snapshot, counted once. Largest group first."
          series={series}
          horizontal
          height={Math.max(280, byCount.length * 38 + 40)}
          format="number"
          footnote="Two status names are abbreviated on the axis: Reactivating (susp.) and Reactivating (term.). Test accounts are excluded from this chart and from every figure computed from the member base — they are dropped in the database, not here."
        />
      </Evidence>
    </Section>
  )
}

/* =================================================================
   3b. THE SHARING ACCOUNT POOL
   ================================================================= */

function SharingAccountPool({ snap, label }: { snap: Snapshot; label: string }) {
  if (snap.kind !== 'ok') {
    return (
      <Section n={2} title="The Sharing Account pool">
        <Unavailable snap={snap} label={label} />
      </Section>
    )
  }

  const { pool, active, activePool, statuses, feeExempt, total } = snap

  if (pool <= 0) {
    return (
      <Section n={2} title="The Sharing Account pool">
        <p>
          No Sharing Account balance is recorded anywhere in the {label} snapshot. That is a
          measurement of zero, not a missing figure — but it is unusual enough to be worth
          confirming against the source file before it is quoted.
        </p>
      </Section>
    )
  }

  const activeShare = activePool / pool
  const restPool = pool - activePool
  const perActive = active > 0 ? activePool / active : null

  // Parts of ONE whole — and a donut is only honest with FEW parts.
  //
  // Do NOT delegate the folding to DonutChart. It folds its tail only when MORE
  // THAN ONE slice is left over (`tail.length > 1`), so handing it exactly seven
  // statuses draws seven arcs. There are ELEVEN statuses in core.ref_member_status,
  // so seven with a non-zero balance is an ordinary month, not a freak one.
  //
  // Fold here instead, and cap at six: past six, fold from the FIFTH so that
  // "Other" always aggregates at least two statuses — folding a single status
  // into an anonymous "Other (1)" would hide its name for no benefit.
  const ranked = statuses.filter((s) => s.pool > 0).sort((a, b) => b.pool - a.pool)
  const named = ranked.length > 6 ? ranked.slice(0, 5) : ranked
  const rest = ranked.slice(named.length)

  const slices: Slice[] = [
    ...named.map((s) => ({ key: s.code, label: s.label, value: s.pool })),
    ...(rest.length > 0
      ? [
          {
            key: '__other',
            label: `Other (${rest.length})`,
            value: rest.reduce((a, s) => a + s.pool, 0),
            slot: 8, // the tail is never a rank-1 colour
          },
        ]
      : []),
  ]

  return (
    <Section
      n={2}
      title="The Sharing Account pool"
      figures={[
        {
          label: 'Total pool',
          value: money(pool),
          hint: `Sharing Account balances standing in ${label}`,
        },
        {
          label: 'Held by Active members',
          value: money(activePool),
          hint: `${pct(activeShare)} of the pool — the balances that can actually be shared`,
        },
        {
          label: 'Fee-exempt members',
          value: num(feeExempt),
          hint:
            total > 0
              ? `${pct(feeExempt / total)} of records — no membership fee is ever due`
              : 'No membership fee is ever due',
        },
      ]}
    >
      <p>
        The Sharing Account balances standing in {label} total <strong>{money(pool)}</strong>.{' '}
        <strong>
          {money(activePool)} ({pct(activeShare)})
        </strong>{' '}
        of that sits with Active members
        {perActive ? (
          <>
            {' '}
            — an average of <strong>{money(perActive)}</strong> each
          </>
        ) : null}
        . The remaining <strong>{money(restPool)}</strong> is recorded against memberships that are
        not currently sharing: ended, on hold, or never activated.
      </p>
      <p>
        Read this as a <strong>stock, not a flow</strong>. It is the balance recorded in the
        snapshot on the day it was taken — not money that moved during the month. Nothing here
        changes until the next snapshot is imported, and the split below is where the money sits,
        not where it is going.
      </p>

      <Evidence>
        <DonutChart
          title={`Sharing Account pool by status — ${label}`}
          subtitle="Where the recorded balance sits. Smaller statuses are folded into Other."
          slices={slices}
          centerLabel="Total pool"
          centerValue={`RM${compact(pool)}`}
          format="money"
          height={280}
          footnote="Sharing Account balances as recorded in the monthly snapshot, in RM."
        />
      </Evidence>
    </Section>
  )
}

/* =================================================================
   3c. HISTORY AND THE GAP
   ================================================================= */

function HistoryAndGap({
  timeline,
  loaded,
  lost,
  pending,
}: {
  timeline: TimelineRow[]
  loaded: TimelineRow[]
  lost: TimelineRow[]
  /** state = 'expected' — due, not yet imported. The same set as mart.v_import_overdue. */
  pending: TimelineRow[]
}) {
  /**
   * ⚠️ THIS SERIES IS NOT THE SAME NUMBER AS THE KPI TILE, AND MUST NOT SAY IT IS.
   *
   * Every point here is `row_count` — the size of the FILE as it was counted at
   * import, test accounts included. The tiles above report `snap.total`, the member
   * base after mart.v_member drops them. The two differ, and for one month we could
   * reconcile them; for EVERY month we cannot, because that would mean scanning
   * eleven snapshots at 1,000 rows a page and this page has an 8s budget.
   *
   * So the honest move is not to force them to agree — it is to stop calling them
   * the same thing. This series is labelled as rows in the snapshot, everywhere it
   * appears: the legend, the title, the prose and the footnote. Do not relabel it
   * "member records" to match the tiles; that would put one label on two different
   * numbers, which is the exact wrong-ratio failure this file's header warns about.
   */
  const series: Series[] = [
    {
      key: 'rows',
      label: 'Rows in the snapshot',
      slot: 1,
      data: timeline.map((t) => ({
        x: t.label,
        // A month we do not hold is NULL, never 0. The line breaks; it does not dive.
        y: t.state === 'loaded' ? t.row_count : null,
      })),
    },
  ]
  const gaps = timeline.filter((t) => t.state !== 'loaded').map((t) => t.label)

  const first = loaded[0]
  const last = loaded[loaded.length - 1]
  const canCompare =
    loaded.length >= 2 && first.row_count != null && last.row_count != null && first.row_count > 0
  const delta = canCompare ? (last.row_count as number) - (first.row_count as number) : 0
  const growth = canCompare ? delta / (first.row_count as number) : 0

  const lostSpan =
    lost.length > 0
      ? lost.length === 1
        ? lost[0].label
        : `${lost[0].label} to ${lost[lost.length - 1].label}`
      : null

  // The two loaded months that sit either side of the hole. These are the ones a
  // careless line would be drawn BETWEEN, so name them rather than assume Dec/Jun.
  const before =
    lost.length > 0
      ? [...loaded].reverse().find((m) => m.period_month < lost[0].period_month)
      : undefined
  const after =
    lost.length > 0
      ? loaded.find((m) => m.period_month > lost[lost.length - 1].period_month)
      : undefined

  const footnoteParts = [
    'Rows counted in each snapshot file at import, before test accounts are excluded — so these sit a little above the member-record figure in the tiles above, which is measured after they are dropped.',
    lostSpan ? `${lostSpan}: permanently lost — no data exists.` : null,
    pending.length > 0 ? `${pending.map((p) => p.label).join(', ')}: due, not yet imported.` : null,
  ].filter(Boolean)

  return (
    <Section
      n={3}
      title={
        lost.length > 0
          ? `History, and the ${spell(lost.length)} months we cannot get back`
          : 'History'
      }
    >
      <p>
        We hold{' '}
        <strong>
          {spell(loaded.length)} monthly snapshot{loaded.length === 1 ? '' : 's'}
        </strong>
        :{' '}
        {loaded.map((m, i) => (
          <span key={m.period_month}>
            {i > 0 && (i === loaded.length - 1 ? ' and ' : ', ')}
            <strong>{m.label}</strong> ({num(m.row_count)} rows)
          </span>
        ))}
        . These are the row counts of the files themselves, taken at import — a shade above the
        member-record figures above, which are counted after test accounts are dropped.
      </p>

      {lostSpan && (
        <p>
          <strong>{lostSpan} do not exist, and never will.</strong> The source system shows only the
          member base as it stands today — it keeps no history — and the download window for those{' '}
          {spell(lost.length)} months was missed. They cannot be reconstructed, bought back, or
          estimated. The line below <strong>breaks</strong> across them, and the band beneath it is
          drawn deliberately: absence is shown, not implied.
          {before && after ? (
            <>
              {' '}
              Joining {before.label} straight to {after.label} would assert {spell(lost.length)}{' '}
              months of smooth growth that no data supports.
            </>
          ) : null}
        </p>
      )}

      {canCompare && (
        <p>
          Read the two ends as two separate observations, not as a trend. The file is{' '}
          <strong>
            {num(Math.abs(delta))} rows {delta >= 0 ? 'larger' : 'smaller'}
          </strong>{' '}
          in {last.label} than in {first.label} (
          <strong>
            {delta >= 0 ? '+' : '−'}
            {pct(Math.abs(growth))}
          </strong>
          ), and that is all we can say. We cannot say when it happened, whether it was steady, or
          whether members joined and left invisibly in between.
        </p>
      )}

      {pending.length > 0 && (
        <p>
          <strong>
            {num(pending.length)} {pending.length === 1 ? 'month is' : 'months are'} overdue right
            now
          </strong>{' '}
          and can still be saved.
          {lost.length > 0 ? ` This is exactly how the ${spell(lost.length)} were lost.` : ''}{' '}
          <Link href="/import" className="font-medium text-primary hover:underline">
            Import the outstanding snapshot
          </Link>{' '}
          before the source rolls it off.
        </p>
      )}

      <Evidence>
        <LineChart
          title="Rows in each monthly snapshot"
          subtitle="Every month the reporting system holds. Shaded bands are months with no measurement."
          series={series}
          gaps={gaps}
          area
          height={300}
          format="number"
          footnote={footnoteParts.join(' ')}
        />
      </Evidence>
    </Section>
  )
}

/* =================================================================
   4. HOW TO READ THIS REPORT
   ================================================================= */

function HowToRead({ monthsLoaded, label }: { monthsLoaded: number; label: string }) {
  return (
    <section className="rounded-[var(--wk-radius-lg)] border border-line-soft bg-surface-alt p-7">
      <h2 className="text-base font-semibold text-primary">How to read this report</h2>

      <dl className="mt-5 grid gap-6 md:grid-cols-3">
        <Note term="The grain is a snapshot, not a ledger">
          Each row behind these figures is <strong>one membership in one month</strong> — its state
          on the day the file was taken. Every month restates the whole base, so a member appears
          once per month they existed in, and someone who left and rejoined has two separate
          memberships. Nothing here counts events; everything counts states.
        </Note>

        <Note term="The numbers move only on import">
          {label} will report exactly the same figures tomorrow as it does today. They change only
          when a new monthly snapshot is loaded — at which point the newest month becomes the
          default reporting period. We hold{' '}
          <strong>
            {spell(monthsLoaded)} month{monthsLoaded === 1 ? '' : 's'} of snapshots
          </strong>
          , and any of them can be selected from the reporting period picker above.
        </Note>

        <Note term="What is not in here">
          Test accounts are excluded in the database, not in this page, so they cannot leak back in.
          Currency is RM throughout. WeKongsi is a{' '}
          <strong>medical cost-sharing community</strong> — the balances above are Sharing Account
          balances held by members, and nothing on this page should be read as anything else.
        </Note>
      </dl>

      <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 border-t border-line pt-5 text-sm">
        <Link href="/calendar" className="font-medium text-primary hover:underline">
          Data Health
        </Link>
        <Link href="/explorer" className="font-medium text-primary hover:underline">
          Explore the member base
        </Link>
        <Link href="/import" className="font-medium text-primary hover:underline">
          Import a snapshot
        </Link>
      </div>
    </section>
  )
}

function Note({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm font-semibold text-ink">{term}</dt>
      <dd className="mt-1.5 text-sm leading-relaxed text-muted [&_strong]:font-semibold [&_strong]:text-ink">
        {children}
      </dd>
    </div>
  )
}

/* =================================================================
   The query — ONE keyset pass over the month
   ================================================================= */

/**
 * Keyset, not `.range()`: `.range(n, n+999)` is OFFSET pagination, and v_member is
 * a seven-table join, so page k would make the planner build and discard k×1000
 * rows. `membership_id > cursor` is a sound cursor because the snapshot PK is
 * (membership_id, period_id) — within one period it is unique and totally ordered.
 *
 * `rowCount` is the calendar's count for the period (mart.v_timeline, definer, not
 * RLS-filtered). It is an UPPER bound on what we should be able to read: v_member
 * drops test accounts, so readable < rowCount is normal. But readable == 0 while
 * rowCount > 0 is an ACCESS BOUNDARY, and must never render as "0 members / RM0.00".
 */
async function summarise(
  sb: Awaited<ReturnType<typeof supabaseServer>>,
  periodId: number,
  rowCount: number | null,
): Promise<Snapshot> {
  if (rowCount != null && rowCount > MAX_ROWS) return { kind: 'too-large', rowCount }

  const byStatus = new Map<string, StatusAgg>()
  let total = 0
  let active = 0
  let activePool = 0
  let atRisk = 0
  let feeExempt = 0
  let pool = 0
  let cursor = 0
  let complete = false

  for (let page = 0; page < MAX_PAGES && !complete; page++) {
    const { data, error } = await sb
      .schema('mart')
      .from('v_member')
      .select('membership_id, status, status_label, is_at_risk, is_fee_exempt, wallet_balance')
      .eq('period_id', periodId)
      .gt('membership_id', cursor)
      .order('membership_id', { ascending: true })
      .limit(PAGE_SIZE)
      .returns<MemberRow[]>()

    // A partial scan can only UNDERSTATE a total. Never publish one.
    if (error || !data) return { kind: 'error' }

    for (const row of data) {
      const bal = row.wallet_balance ?? 0
      total++
      pool += bal
      if (row.status === 'Active') {
        active++
        activePool += bal
      }
      if (row.is_at_risk) atRisk++
      if (row.is_fee_exempt) feeExempt++

      const seen = byStatus.get(row.status)
      if (seen) {
        seen.count++
        seen.pool += bal
      } else {
        byStatus.set(row.status, {
          code: row.status,
          label: row.status_label,
          count: 1,
          pool: bal,
        })
      }

      cursor = row.membership_id
    }

    // A short page is the end of the period. The totals are now exact.
    if (data.length < PAGE_SIZE) complete = true
  }

  if (!complete) return { kind: 'too-large', rowCount: rowCount ?? total }
  if (total === 0 && (rowCount ?? 0) > 0) return { kind: 'restricted', rowCount: rowCount ?? 0 }
  if (total === 0) return { kind: 'error' }

  return {
    kind: 'ok',
    total,
    active,
    activePool,
    atRisk,
    feeExempt,
    pool,
    statuses: [...byStatus.values()],
  }
}

/** ?period=Jun-26 (label, canonical) or ?period=9 (period_id, for inbound links). */
function resolvePeriod(
  raw: string | string[] | undefined,
  loaded: Array<TimelineRow & { period_id: number }>,
): (TimelineRow & { period_id: number }) | null {
  const want = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  if (!want) return null

  const byLabel = loaded.find((p) => p.label.toLowerCase() === want.toLowerCase())
  if (byLabel) return byLabel

  const id = Number(want)
  if (Number.isInteger(id)) return loaded.find((p) => p.period_id === id) ?? null

  return null
}

/* =================================================================
   Presentational bits
   ================================================================= */



/**
 * We could not stand behind a number, so we print none. A quietly understated
 * total — or a confident RM0.00 that really means "you have no access" — is worse
 * than an honest blank.
 */
function Unavailable({ snap, label }: { snap: Exclude<Snapshot, { kind: 'ok' }>; label: string }) {
  if (snap.kind === 'restricted') {
    return (
      <p>
        {label} holds <strong>{num(snap.rowCount)} member records</strong>, but your account cannot
        read member-level rows, so this section has no figures to report. That is a permissions
        boundary, not an empty month — the history below is still accurate. Ask an administrator if
        you need member-level access.
      </p>
    )
  }

  if (snap.kind === 'too-large') {
    return (
      <p>
        {label} holds <strong>{num(snap.rowCount)} member records</strong> — more than this page
        will total in the application tier without risking an understated figure. Summarising a
        month this size needs a database-side aggregate.
      </p>
    )
  }

  return (
    <p>
      The figures for {label} could not be read, so this section shows none rather than a partial
      total. Reload the page; if it keeps happening, the snapshot may need to be re-imported.
    </p>
  )
}

function NotReady({ reason }: { reason: 'not-configured' | 'no-schema' }) {
  return (
    <div className="space-y-8">
      <Hero period={null} generated={date(new Date().toISOString())} periods={[]} />
      <EmptyState
        title={
          reason === 'not-configured'
            ? 'Supabase is not configured yet'
            : 'No reporting data is available yet'
        }
      >
        {reason === 'not-configured' ? (
          <>
            Copy <code className="text-ink">.env.example</code> to{' '}
            <code className="text-ink">.env.local</code> and fill in your Supabase URL and keys, then
            reload this page.
          </>
        ) : (
          <>
            Run the migrations in <code className="text-ink">supabase/migrations</code>, then import
            the first monthly snapshot to populate the reporting views.{' '}
            <Link href="/import" className="font-medium text-primary hover:underline">
              Go to Import
            </Link>
            .
          </>
        )}
      </EmptyState>
    </div>
  )
}

/* =================================================================
   Report layout primitives
   ================================================================= */

export type SectionFigure = { label: string; value: string; hint?: string }

/**
 * A numbered report section.
 *
 * THE LAYOUT PROBLEM THIS SOLVES
 * ------------------------------
 * Prose keeps a ~68ch measure, because a line of text stretched across 1400px is
 * genuinely hard to read — the eye loses its place on the return sweep. But a
 * 68ch paragraph in a 1400px column leaves two-thirds of the width empty, and
 * that reads as a bug rather than as whitespace.
 *
 * So the section's KEY FIGURES float into that space, beside the sentence that
 * explains them: the numbers a reader wants to quote are lifted out of the
 * paragraph instead of being buried in it, and the void is filled with something
 * worth reading.
 *
 * The chart then CLEARS the float and takes the full width. A float is used here
 * rather than a grid on purpose — a grid item cannot be widened past its own
 * area (percentage margins on a grid item resolve against that area, not the
 * container), so a chart nested in a 7-of-12 prose cell would be squeezed all
 * over again. `clear-both` on the evidence block is what lets it break out.
 */
function Section({
  n,
  title,
  figures,
  children,
}: {
  n: number
  title: string
  /** Lifted out of the prose and set beside it. 2–4 is the useful range. */
  figures?: SectionFigure[]
  children: ReactNode
}) {
  return (
    <section>
      <div className="flex items-baseline gap-3">
        {/* text-muted, NOT text-faint: #8792A6 on the page wash is 2.99:1 and
            fails AA for text. #64708A is 4.73:1. aria-hidden hides it from a
            screen reader; it does not excuse it from being legible. */}
        <span aria-hidden className="tnum text-xs font-semibold tracking-wide text-muted">
          {String(n).padStart(2, '0')}
        </span>
        <h2 className="text-xl font-semibold tracking-tight text-primary">{title}</h2>
      </div>

      <div className={`wk-prose mt-3.5 ${figures && figures.length > 0 ? 'wk-prose--aside' : ''}`}>
        {figures && figures.length > 0 && (
          <aside className="mb-6 lg:float-right lg:mb-4 lg:ml-12 lg:w-[36%]">
            <dl className="divide-y divide-line-soft rounded-lg border border-line-soft bg-surface px-5 shadow-soft">
              {figures.map((f) => (
                <div key={f.label} className="py-4">
                  <dt className="text-[0.6875rem] font-semibold uppercase tracking-wider text-primary">
                    {f.label}
                  </dt>
                  <dd className="tnum mt-1 text-2xl font-semibold leading-none text-ink">
                    {f.value}
                  </dd>
                  {f.hint && <dd className="mt-1.5 text-xs leading-snug text-muted">{f.hint}</dd>}
                </div>
              ))}
            </dl>
          </aside>
        )}
        {children}
      </div>
    </section>
  )
}

/**
 * The chart sits under the sentence it evidences — never in a grid of its own.
 * `clear-both` drops it below the floated figures panel so it takes the FULL
 * section width instead of inheriting the prose measure.
 */
function Evidence({ children }: { children: ReactNode }) {
  return <div className="clear-both pt-8">{children}</div>
}

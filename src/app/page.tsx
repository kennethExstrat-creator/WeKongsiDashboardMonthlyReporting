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
import { ChartControls, type StatusOption } from '@/components/overview/ChartControls'
import { PeriodPicker } from '@/components/overview/PeriodPicker'
import { Badge, EmptyState } from '@/components/ui'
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
 *       mart.v_status_by_period — a DEFINER view that authorises ITSELF:
 *                         core.can_read_rows() is in its WHERE clause, so a `viewer`
 *                         (aggregates only, never an individual's row) reads ZERO rows
 *                         from it. It is an aggregate, but it is NOT a backdoor.
 *       mart.v_timeline — definer rights, no gate. Every signed-in role sees the truth.
 *     A viewer therefore gets a real timeline and an empty status read. Rendering
 *     that as "0 members / RM0.00" would be a financial page stating a falsehood,
 *     so we detect it and say so instead (see `Snapshot`, kind: 'restricted').
 *
 * THE QUERIES. TWO. That is the whole page.
 *   1. mart.v_timeline          — one row per month. Bounded by the calendar.
 *   2. mart.v_status_by_period  — one row per (month × status), ~11 a month, fetched
 *                                 for the selected month AND the previous snapshot in
 *                                 a single `.in()`. ~22 rows.
 *
 * This page used to keyset-scan the whole month out of mart.v_member — 19 round trips
 * for an 18k-row snapshot, and 38 once you wanted a second month beside it, to arrive
 * at eleven numbers. Every figure it reported (total, Active, at-risk, fee-exempt, the
 * Sharing Account pool and its split) is a SUM OVER STATUSES, so the database does it
 * now. Both reads apply the same filters over the same joins — `not p.is_test`,
 * core.can_read_rows() — and the six figures were checked row-for-row against the old
 * scan on all three loaded months before it was deleted. They are identical.
 *
 * Do not reintroduce the scan to add a per-member figure. If you need one, aggregate it
 * in a view: PostgREST caps a page at 1000 rows and kills `authenticated` queries at 8s,
 * and a partial scan can only UNDERSTATE a total — silently, and in the CFO's direction
 * of least suspicion.
 */

export const metadata = { title: 'Member Report — WeKongsi Reporting' }
export const dynamic = 'force-dynamic'

/* =================================================================
   Shape of the world
   ================================================================= */

type PeriodState = 'loaded' | 'unavailable' | 'expected'

type TimelineRow = {
  period_id: number | null
  /** 'YYYY-MM-DD', always the 1st. The only sound basis for "how far apart are these?" */
  period_month: string
  label: string
  state: PeriodState
  /** The calendar's own count. NOT RLS-filtered — this is ground truth. */
  row_count: number | null
}

/** A month we actually HOLD. The type-level guarantee that period_id is not null. */
type LoadedPeriod = TimelineRow & { period_id: number }

/** One row of mart.v_status_by_period: one status, in one month. ~11 rows a month. */
type StatusRow = {
  period_label: string
  period_month: string
  /** st.code — 'Active', 'Suspended', … (see core.ref_member_status). */
  status: string
  /** st.label — the display name. 'Reactivating (Suspended)', … */
  status_label: string
  is_at_risk: boolean
  sort_order: number
  members: number
  /** Sharing Account balances recorded against this status, in RM. */
  pool: number
  /** Memberships on which no membership fee is ever due — the sentinel, decoded. */
  fee_exempt: number
}

type StatusAgg = {
  code: string
  label: string
  count: number
  /** Sharing Account balances recorded against this status, in RM. */
  pool: number
  /** core.ref_member_status.sort_order — the business's own ordering of the statuses. */
  sortOrder: number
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
  | { kind: 'error' }

type OkSnapshot = Extract<Snapshot, { kind: 'ok' }>

/**
 * THE SECOND OBSERVATION — and the most dangerous object on this page.
 *
 * `prev` is the previous snapshot we HOLD. It is very often NOT the previous month:
 *
 *     selected Dec-25 → prev Nov-25   one month apart.  A month-on-month change.
 *     selected Jun-26 → prev Dec-25   SIX months apart, five of them missing.
 *                                     NOT a month-on-month change. Not even close.
 *
 * Between Dec-25 and Jun-26 the fee-exempt cohort went from 701 members to 12. Shown
 * as a monthly move that is a −98.3% collapse in a month, which never happened: it
 * happened at some unknown point across five months nobody was watching. `consecutive`
 * is the ONLY licence to use the words "month-on-month" anywhere in this section, and
 * every consumer of this type must branch on it.
 */
type Comparison = {
  prev: LoadedPeriod
  snap: OkSnapshot
  /** Whole calendar months between the two. Derived from period_month. Never assumed. */
  monthsApart: number
  /** Months in between that we do not hold. Derived. Never 5, never typed in. */
  missing: number
  /** Their labels, but only when the calendar accounts for every one of them. */
  missingLabels: string[]
  /** Of the missing months, how many are gone for good vs merely not imported yet. */
  lost: number
  pending: number
  /** Adjacent months, nothing in between. The only case that is a monthly movement. */
  consecutive: boolean
}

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

/** A change, with its sign attached. '+151', '−20'. Never a bare number. */
const signed = (n: number) => `${n < 0 ? '−' : '+'}${num(Math.abs(n))}`
const signedPct = (delta: number, base: number) =>
  base === 0 ? '—' : `${delta < 0 ? '−' : '+'}${pct(Math.abs(delta / base))}`
const months = (n: number) => `${num(n)} month${n === 1 ? '' : 's'}`

/**
 * Whole months between two period_months, parsed from the 'YYYY-MM-DD' STRING.
 *
 * Not `new Date(a) - new Date(b)`: that parses the 1st of the month as UTC midnight,
 * which in a UTC+8 render is still the previous month locally — so Dec-25 → Jun-26
 * would come out as 5 months on one machine and 6 on another. The distance between
 * two months is arithmetic on the calendar, and never on a clock.
 */
function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number)
  const [ty, tm] = to.split('-').map(Number)
  return (ty - fy) * 12 + (tm - fm)
}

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
    (t): t is LoadedPeriod => t.state === 'loaded' && t.period_id != null,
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

  /**
   * THE PREVIOUS SNAPSHOT — the latest month we HOLD that is strictly before the
   * selected one. `loaded` is ascending, so this is the last one under it.
   *
   * It is NOT "the previous month" and must never be called that. Jan-26 … May-26
   * do not exist, so for Jun-26 this resolves to Dec-25 — six months back, across a
   * hole. For Nov-25, the earliest month we hold, it resolves to nothing at all.
   */
  const previous = [...loaded].reverse().find((p) => p.period_month < selected.period_month) ?? null

  // ONE request for BOTH months. ~22 rows: eleven statuses × two months.
  const { data: statusData, error: statusError } = await sb
    .schema('mart')
    .from('v_status_by_period')
    .select(
      'period_label, period_month, status, status_label, is_at_risk, sort_order, members, pool, fee_exempt',
    )
    .in('period_label', previous ? [selected.label, previous.label] : [selected.label])
    .order('sort_order', { ascending: true })
    .returns<StatusRow[]>()

  // Same discipline as the timeline read above: PostgREST puts failure in `error`
  // and returns an empty array. Unhandled, a permission fault would render as a
  // month with no members in it — a confident, well-typeset lie.
  const rows = statusError ? [] : (statusData ?? [])

  const snap = summarise(
    rows.filter((r) => r.period_label === selected.label),
    selected.row_count,
    statusError != null,
  )

  /**
   * The comparison is BUILT WHETHER OR NOT the toggle is on: the control needs the
   * month's name to label itself with, and the reader needs to know a comparison is
   * available before they can ask for it. Only the CHART is gated on ?compare=1.
   */
  const prevSnap = previous ? fold(rows.filter((r) => r.period_label === previous.label)) : null
  const comparison: Comparison | null =
    previous && prevSnap ? compare(previous, prevSnap, selected, timeline) : null

  const compareOn = isOn(sp.compare) && comparison != null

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

          Full width — flush with the hero card, left and right. The reading
          measure is NOT controlled here: the floated figures panel controls it.
          The panel is 44% of the column, so whatever the viewport, the prose that
          runs beside it lands between ~60ch and ~77ch — inside the range where a
          line stays comfortable and the eye doesn't lose its place on the return
          sweep. Widen the panel to shorten the line; never cap the prose here, or
          it stops short of the panel and opens a dead channel between them.
          ============================================================ */}
      <div className="space-y-12">
        <StatusMix
          snap={snap}
          label={selected.label}
          comparison={comparison}
          compareOn={compareOn}
          statusParam={sp.status}
        />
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

function StatusMix({
  snap,
  label,
  comparison,
  compareOn,
  statusParam,
}: {
  snap: Snapshot
  label: string
  /** The previous snapshot, if one exists. Present even when the toggle is off. */
  comparison: Comparison | null
  compareOn: boolean
  statusParam: string | string[] | undefined
}) {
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

  // The PROSE describes the month, so it is computed from the whole month — never
  // from whatever the chart happens to be filtered to. A filter narrows the evidence;
  // it does not change what the snapshot says.
  const ranked = [...statuses].sort((a, b) => b.count - a.count)
  const topOther = ranked.find((s) => s.code !== 'Active')

  const cmp = compareOn ? comparison : null
  const prevOf = (code: string) => cmp?.snap.statuses.find((s) => s.code === code) ?? null
  const prevCount = (code: string) => prevOf(code)?.count ?? 0

  /**
   * The chart's categories.
   *
   * Ordered by the SELECTED month's count, descending — and that one order drives
   * BOTH series. Sorting each series by its own values would put a different status
   * at each row of the two bars in a band, which is not a comparison, it is a trap.
   *
   * A status can exist in the comparison month and not in this one (the view emits no
   * row for a status nobody holds). Include it, at zero. A zero we draw is a fact; a
   * zero we silently drop is a status that vanished without anyone being told.
   */
  const known = new Set(statuses.map((s) => s.code))
  const catalog: StatusAgg[] = cmp
    ? [
        ...statuses,
        ...cmp.snap.statuses.filter((s) => !known.has(s.code)).map((s) => ({ ...s, count: 0, pool: 0 })),
      ]
    : statuses
  const ordered = [...catalog].sort(
    (a, b) => b.count - a.count || prevCount(b.code) - prevCount(a.code),
  )

  const filter = resolveStatus(statusParam, ordered)
  const cats = filter ? ordered.filter((s) => s.code === filter.code) : ordered

  /**
   * Slot 1 is ALWAYS the selected month and slot 2 ALWAYS the comparison, whichever
   * is chronologically first. Colour follows the ENTITY: if green meant "the earlier
   * month" for Dec-25 and "the later month" for Jun-26, a reader who changed the
   * period would have every bar swap meaning underneath them without a single pixel
   * moving. Do not make the colour depend on the ordering.
   */
  const series: Series[] = [
    {
      key: label,
      label,
      slot: 1,
      data: cats.map((s) => ({ x: axisLabel(s.label), y: s.count })),
    },
    ...(cmp
      ? [
          {
            key: cmp.prev.label,
            label: cmp.prev.label,
            slot: 2,
            data: cats.map((s) => ({ x: axisLabel(s.label), y: prevCount(s.code) })),
          },
        ]
      : []),
  ]

  const subject = filter ? `${filter.label} member records` : 'Member records by status'
  const title = cmp ? `${subject} — ${label} vs ${cmp.prev.label}` : `${subject} — ${label}`

  const lines: string[] = []
  if (filter) lines.push(`Only ${filter.label} — ${num(filter.count)} of ${num(total)} member records`)
  if (cmp) {
    lines.push(
      cmp.consecutive
        ? `${cmp.prev.label} → ${label} · consecutive snapshots · a genuine month-on-month change`
        : `${cmp.prev.label} → ${label} · ${months(cmp.monthsApart)} apart · ${months(
            cmp.missing,
          )} missing in between — not a month-on-month change`,
    )
  } else if (!filter) {
    lines.push('Every membership in the snapshot, counted once. Largest group first')
  }

  // Only ever computed when the two months are ADJACENT. A per-status delta across the
  // hole would be a monthly figure for a change that took an unknown number of months.
  const movers =
    cmp && cmp.consecutive
      ? cats
          .map((s) => ({ label: s.label, delta: s.count - prevCount(s.code) }))
          .filter((m) => m.delta !== 0)
          .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
          .slice(0, 6)
      : []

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

      {cmp && <Movement cmp={cmp} snap={snap} label={label} />}

      <Evidence>
        <BarChart
          title={title}
          subtitle={`${lines.join('. ')}.`}
          series={series}
          horizontal
          /* Two bars need a taller band than one, or the grouped pair is squeezed to
             a few pixels each and the comparison becomes unreadable. */
          height={Math.max(cmp ? 160 : 140, cats.length * (cmp ? 54 : 38) + 40)}
          format="number"
          categoryLabel="Status"
          /* The percentage is measured FROM the earlier snapshot, so cmp.prev is
             always the base — never the selected month, whichever way round the
             two are read on screen.

             The header names the window, and that is not decoration. Across the
             five-month hole, "Change" on its own would be read as a monthly rate,
             which is precisely what the difference between two non-adjacent
             snapshots is not. The same rule keeps `movers` (above) silent here. */
          change={
            cmp
              ? {
                  from: cmp.prev.label,
                  to: label,
                  header: cmp.consecutive
                    ? 'Change'
                    : `Change over ${months(cmp.monthsApart)}`,
                }
              : undefined
          }
          action={
            <>
              {/* The badge is not decoration and it is not a footnote. It is the one
                  thing a reader who reads nothing else must still see. */}
              {cmp && !cmp.consecutive && <Badge tone="risk">Not a month-on-month change</Badge>}
              <ChartControls
                compare={compareOn}
                compareLabel={comparison?.prev.label ?? null}
                status={filter?.code ?? null}
                statuses={statusOptions(statuses)}
              />
            </>
          }
          footnote={
            <>
              {cmp && !cmp.consecutive && (
                <p className="mb-2 font-medium text-ink">
                  {cmp.prev.label} and {label} are <strong>{months(cmp.monthsApart)} apart</strong>,
                  not one. The {months(cmp.missing)} in between
                  {cmp.missingLabels.length > 0 ? ` (${cmp.missingLabels.join(', ')})` : ''} are not
                  held: {missingBecause(cmp)}. Whatever moved between the two bars therefore moved
                  at an unknown point inside that window — it cannot be attributed to a month, and
                  the difference between a pair of bars is not a monthly rate.
                </p>
              )}
              {cmp && cmp.consecutive && (
                <p className="mb-2 font-medium text-ink">
                  {cmp.prev.label} is the snapshot immediately before {label}, with nothing missing
                  between them, so each pair of bars is a genuine month-on-month change.
                  {movers.length > 0 && (
                    <>
                      {' '}
                      Largest movements:{' '}
                      {movers.map((m, i) => (
                        <span key={m.label}>
                          {i > 0 && ', '}
                          {m.label} <span className="tnum">{signed(m.delta)}</span>
                        </span>
                      ))}
                      .
                    </>
                  )}
                </p>
              )}
              <p>
                Two status names are abbreviated on the axis: Reactivating (susp.) and Reactivating
                (term.). Test accounts are excluded from this chart and from every figure computed
                from the member base — they are dropped in the database, not here.
              </p>
            </>
          }
        />
      </Evidence>
    </Section>
  )
}

/**
 * The comparison, IN WORDS — because the reader who takes one number away from this
 * page takes it from a sentence, not from a bar.
 *
 * The two branches are not a style choice. One says "month-on-month" and the other is
 * forbidden from saying it, and which one runs is decided by `consecutive`, which is
 * derived from the calendar. There is no third branch, and there is no shared sentence
 * that could drift into covering both.
 */
function Movement({ cmp, snap, label }: { cmp: Comparison; snap: OkSnapshot; label: string }) {
  const prev = cmp.snap
  const dTotal = snap.total - prev.total
  const dActive = snap.active - prev.active
  const dRisk = snap.atRisk - prev.atRisk

  if (cmp.consecutive) {
    return (
      <p>
        Against <strong>{cmp.prev.label}</strong> — the snapshot immediately before this one, with
        no month missing between them — the base moved from {num(prev.total)} to{' '}
        <strong>{num(snap.total)}</strong> records (
        <strong>
          {signed(dTotal)}, {signedPct(dTotal, prev.total)}
        </strong>
        ), the Active cohort from {num(prev.active)} to <strong>{num(snap.active)}</strong> (
        <strong>
          {signed(dActive)}, {signedPct(dActive, prev.active)}
        </strong>
        ), and the at-risk group from {num(prev.atRisk)} to <strong>{num(snap.atRisk)}</strong> (
        <strong>{signed(dRisk)}</strong>). These are{' '}
        <strong>genuine month-on-month movements</strong>: the two months are consecutive, so a
        change between them happened in {label} and nowhere else.
      </p>
    )
  }

  return (
    <p>
      The chart below compares {label} against <strong>{cmp.prev.label}</strong> — the last snapshot
      before the {spell(cmp.missing)} months we do not hold, and{' '}
      <strong>{months(cmp.monthsApart)} earlier, not one</strong>. Between the two{' '}
      <strong>observations</strong> the base moved from {num(prev.total)} to{' '}
      <strong>{num(snap.total)}</strong> records ({signed(dTotal)}), the Active cohort from{' '}
      {num(prev.active)} to <strong>{num(snap.active)}</strong> ({signed(dActive)}), and the at-risk
      group from {num(prev.atRisk)} to <strong>{num(snap.atRisk)}</strong> ({signed(dRisk)}).{' '}
      <strong>None of that is a monthly change.</strong> We cannot say when any of it happened,
      whether it was steady, or what the base did in between — a cohort could have collapsed and
      partly recovered inside that window and this chart would look exactly the same. Two
      observations, {months(cmp.monthsApart)} apart. Nothing more may be read into them.
    </p>
  )
}

/** Why the months between the two observations are not held. Derived, not assumed. */
function missingBecause(cmp: Comparison): string {
  if (cmp.pending === 0)
    return 'they were permanently lost — the source system keeps no history, and the download window closed'
  if (cmp.lost === 0) return 'they have not been imported yet'
  return `${months(cmp.lost)} were permanently lost and ${months(cmp.pending)} have not been imported yet`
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
      figures={[
        {
          label: 'Snapshots held',
          value: num(loaded.length),
          hint: loaded.length > 0 ? `${loaded[0].label} to ${loaded[loaded.length - 1].label}` : '—',
        },
        {
          label: 'Months permanently lost',
          value: num(lost.length),
          hint: lostSpan
            ? `${lostSpan} — the source keeps no history, so they cannot be reconstructed`
            : 'None',
        },
        {
          label: 'Overdue right now',
          value: num(pending.length),
          hint:
            pending.length > 0
              ? `${pending.map((p) => p.label).join(', ')} — still savable, but not for long`
              : 'Nothing outstanding',
        },
      ]}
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
   Folding the month — eleven rows in, six figures out
   ================================================================= */

/**
 * Every figure this page reports is a SUM OVER STATUSES, so it folds out of the ~11
 * rows mart.v_status_by_period gives us for a month. There is no scan and no cursor:
 * the numbers cannot be half-read, and a page that cannot be half-read cannot quietly
 * understate a total.
 *
 * Checked row-for-row against the keyset scan this replaced, on all three loaded
 * months — total, Active, the Active pool, at-risk, fee-exempt and the whole pool are
 * identical to the cent (Jun-26: 18,066 records, 6,159 Active, RM898,660.41 of
 * RM1,110,195.97). The two reads apply the same filters over the same joins, which is
 * WHY they agree; if you ever change one, change the other or they will drift apart in
 * silence.
 *
 * Returns null for a month with no readable rows. That is not "an empty month" — the
 * caller has to decide whether it means a permissions boundary or a fault, and it may
 * not paper over either with a zero.
 */
function fold(rows: StatusRow[]): OkSnapshot | null {
  if (rows.length === 0) return null

  let total = 0
  let active = 0
  let activePool = 0
  let atRisk = 0
  let feeExempt = 0
  let pool = 0
  const statuses: StatusAgg[] = []

  for (const r of rows) {
    total += r.members
    pool += r.pool
    atRisk += r.is_at_risk ? r.members : 0
    feeExempt += r.fee_exempt
    if (r.status === 'Active') {
      active += r.members
      activePool += r.pool
    }
    statuses.push({
      code: r.status,
      label: r.status_label,
      count: r.members,
      pool: r.pool,
      sortOrder: r.sort_order,
    })
  }

  return { kind: 'ok', total, active, activePool, atRisk, feeExempt, pool, statuses }
}

/**
 * `rowCount` is the calendar's count for the period (mart.v_timeline, definer, not
 * RLS-filtered). It is an UPPER bound on what we should be able to read: the status
 * view drops test accounts, so readable < rowCount is normal. But readable == 0 while
 * rowCount > 0 is an ACCESS BOUNDARY, and must never render as "0 members / RM0.00".
 */
function summarise(rows: StatusRow[], rowCount: number | null, failed: boolean): Snapshot {
  if (failed) return { kind: 'error' }
  const ok = fold(rows)
  if (ok) return ok
  if ((rowCount ?? 0) > 0) return { kind: 'restricted', rowCount: rowCount ?? 0 }
  return { kind: 'error' }
}

/**
 * How far apart are the two observations, and what is missing between them?
 *
 * BOTH ARE DERIVED. Not 6, not 5, not "the previous month" — the answer changes with
 * the month the reader picked, and hardcoding either would make the page right for
 * Jun-26 and a fabrication for every other selection.
 *
 * `prev` is the ADJACENT loaded snapshot, so every calendar month strictly between the
 * two is by definition a month we do not hold: the missing count is the distance minus
 * one. The timeline is then consulted for their NAMES and for whether they are gone for
 * good ('unavailable') or merely late ('expected') — a distinction the reader is owed,
 * because one of them can still be fixed.
 */
function compare(
  prev: LoadedPeriod,
  snap: OkSnapshot,
  selected: LoadedPeriod,
  timeline: TimelineRow[],
): Comparison {
  const monthsApart = monthsBetween(prev.period_month, selected.period_month)
  const missing = Math.max(monthsApart - 1, 0)

  const between = timeline.filter(
    (t) => t.period_month > prev.period_month && t.period_month < selected.period_month,
  )

  return {
    prev,
    snap,
    monthsApart,
    missing,
    // Name them only if the calendar accounts for all of them. A partial list read as
    // a complete one would understate the hole, which is the one direction it must
    // never err in.
    missingLabels: between.length === missing ? between.map((t) => t.label) : [],
    lost: between.filter((t) => t.state === 'unavailable').length,
    pending: between.filter((t) => t.state === 'expected').length,
    consecutive: monthsApart === 1 && missing === 0,
  }
}

/* =================================================================
   Reading the URL — the view IS the query string
   ================================================================= */

/** ?compare=1. Lenient in what it accepts; the absence of the param is the default. */
function isOn(raw: string | string[] | undefined): boolean {
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'on' || v === 'yes'
}

/** ?status=Active — the status CODE. Anything unrecognised falls back to all. */
function resolveStatus(raw: string | string[] | undefined, statuses: StatusAgg[]): StatusAgg | null {
  const want = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  if (!want || want.toLowerCase() === 'all') return null
  return statuses.find((s) => s.code.toLowerCase() === want.toLowerCase()) ?? null
}

/** The filter's options: the business's own ordering (sort_order), not the chart's. */
function statusOptions(statuses: StatusAgg[]): StatusOption[] {
  return [...statuses]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((s) => ({ code: s.code, label: s.label, count: s.count }))
}

/** ?period=Jun-26 (label, canonical) or ?period=9 (period_id, for inbound links). */
function resolvePeriod(
  raw: string | string[] | undefined,
  loaded: LoadedPeriod[],
): LoadedPeriod | null {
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

  // There is no 'too-large' case any more, and there should never be one again: the
  // figures are folded from ~11 database-side aggregate rows, so the size of the month
  // does not enter into it. If you find yourself needing that branch back, you have
  // reintroduced an application-tier scan — don't.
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
          <aside className="mb-6 lg:float-right lg:mb-4 lg:ml-12 lg:w-[44%]">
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

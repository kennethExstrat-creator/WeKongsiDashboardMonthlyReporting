import Link from 'next/link'
import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'

import { ExplorerFilters, type ExportResult, type PeriodOption } from '@/components/ExplorerFilters'
import { Badge, Card, EmptyState, PageHeader, Table, Td, Th, statusTone } from '@/components/ui'
import { date, money, nric as fmtNric, num } from '@/lib/format'
import { supabaseServer } from '@/lib/supabase/server'

/**
 * DATA EXPLORER — the raw member base, one month at a time.
 *
 * Everything a user chooses lives in the URL, so a view is a link: an analyst can
 * paste "the 41 suspended deluxe members in Jun-26" into chat and the person who
 * opens it sees exactly that. Back/forward work because they are just navigations.
 *
 * TWO THINGS THIS SCREEN IS CAREFUL ABOUT.
 *
 * (1) NRIC. mart.v_member masks it IN THE DATABASE for non-admins, and this screen
 *     never tries to undo that — it renders whatever it was handed. The search box
 *     therefore matches the MASKED string, which turns out to be a feature rather
 *     than a compromise: `.ilike('nric', '%1234')` finds a member by the last four
 *     digits an analyst already has, without the app ever putting a full NRIC on
 *     screen. The same masking flows through to the CSV export, because the export
 *     reads the same view as the caller.
 *
 * (2) The 8-second query budget. The table is server-paginated at 50 rows, counts
 *     are `head:true` count queries rather than "pull the rows and length them",
 *     and the export walks the result set by KEYSET (membership_id > cursor), never
 *     by deep OFFSET — v_member is a multi-table join, so `.range(49000, 49999)`
 *     would make the planner build and throw away 49k rows to hand back 1000.
 *     The screen's own paging does use .range(), which is correct at these depths
 *     (a month is a few thousand rows) and keeps "page 37" addressable in the URL.
 */

export const metadata = { title: 'Data Explorer — WeKongsi Reporting' }
export const dynamic = 'force-dynamic'

/* =================================================================
   Shape of the world
   ================================================================= */

type MemberRow = {
  membership_id: number
  person_id: number
  full_name: string | null
  /** ALREADY masked by the DB for non-admins. Never unmask, never re-derive. */
  nric: string | null
  nric_is_revealed: boolean
  age_at_period: number | null
  gender: string | null
  status: string
  status_label: string
  is_paying: boolean
  is_terminal: boolean
  is_at_risk: boolean
  package: string | null
  payment_freq: string | null
  wallet_balance: number | null // the DB column. It is LABELLED "Sharing Account".
  is_fee_exempt: boolean
  referrer: string | null
  account_owner: string | null
  joined_at: string | null
}

const ROW_COLUMNS =
  'membership_id, person_id, full_name, nric, nric_is_revealed, age_at_period, gender, ' +
  'status, status_label, is_paying, is_terminal, is_at_risk, package, payment_freq, ' +
  'wallet_balance, is_fee_exempt, referrer, account_owner, joined_at'

/**
 * The eleven statuses, as a closed set. Hardcoding a list the DB owns is normally a
 * smell, but a <select> has to be built from something, and PostgREST cannot do
 * SELECT DISTINCT. Making it a closed set buys a second thing that matters more:
 * `?status=` is user input that ends up in a query, and only a value that appears
 * here is ever passed to .eq(). Anything else is dropped, not escaped.
 */
const STATUSES = [
  'Active',
  'Reactivating From Suspended',
  'Reactivating From Terminated',
  'Suspended',
  'Pending Payment',
  'Probation',
  'Created',
  'Probation Rejected',
  'Refunding',
  'Refunded',
  'Terminated',
] as const

const PACKAGES = ['standard', 'deluxe'] as const
const FREQS = ['MONTHLY', 'QUARTERLY', 'ANNUALLY'] as const

const SORTS = {
  full_name: 'Name',
  age_at_period: 'Age',
  wallet_balance: 'Sharing Account',
  joined_at: 'Joined',
} as const
type SortKey = keyof typeof SORTS

const PAGE_SIZE = 50
const EXPORT_CHUNK = 1000 // PostgREST hard cap per request
const EXPORT_CAP = 50_000 // ~8× the largest expected month; a guard, not a target

type Filters = {
  periodId: number
  status: string | null
  pkg: string | null
  freq: string | null
  q: string
  emptySharingAccount: boolean
  atRisk: boolean
  feeExempt: boolean
  sort: SortKey
  dir: 'asc' | 'desc'
  page: number
}

type Sb = Awaited<ReturnType<typeof supabaseServer>>

/* =================================================================
   Parsing — every value that reaches a query is validated, not trusted
   ================================================================= */

/** Membership of a closed set, or nothing. Never a passthrough. */
function oneOf<T extends string>(raw: string | null, allowed: readonly T[]): T | null {
  const hit = allowed.find((a) => a === raw)
  return hit ?? null
}

/**
 * The search term is the only free text on this screen, and it lands inside a
 * PostgREST `or=(...)` expression, so it gets scrubbed twice over:
 *
 *   " and \  break out of the quoted value we wrap it in
 *   % _ *    are LIKE metacharacters — a user pasting "100%" must not turn into a
 *            wildcard that matches the entire member base
 *
 * What survives is quoted in the filter string below, so commas, dots, brackets and
 * slashes (a/l, bt., d/o — all normal in Malaysian names) still search literally.
 */
function sanitizeSearch(raw: string | null): string {
  if (!raw) return ''
  return raw
    .replace(/["\\%_*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

function parseFilters(sp: URLSearchParams, periodId: number): Filters {
  const pageRaw = Number(sp.get('page'))
  return {
    periodId,
    status: oneOf(sp.get('status'), STATUSES),
    pkg: oneOf(sp.get('package'), PACKAGES),
    freq: oneOf(sp.get('freq'), FREQS),
    q: sanitizeSearch(sp.get('q')),
    emptySharingAccount: sp.get('empty') === '1',
    atRisk: sp.get('risk') === '1',
    feeExempt: sp.get('exempt') === '1',
    sort: oneOf(sp.get('sort'), Object.keys(SORTS) as SortKey[]) ?? 'full_name',
    dir: sp.get('dir') === 'desc' ? 'desc' : 'asc',
    page: Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1,
  }
}

/** Any filter beyond "which month" — drives the Reset affordance and the empty state. */
function hasNarrowing(f: Filters): boolean {
  return Boolean(f.status || f.pkg || f.freq || f.q || f.emptySharingAccount || f.atRisk || f.feeExempt)
}

/* =================================================================
   The one query builder. The screen and the export share it, which is the
   only way "export the current view" can be true rather than aspirational.
   ================================================================= */

function buildQuery(sb: Sb, f: Filters, select: string, opts?: { count: 'exact'; head: true }) {
  // .schema('mart') is not optional. An unqualified .from() hits `public`, which is
  // empty, and returns zero rows with no error — a silent, confident lie.
  let q = sb.schema('mart').from('v_member').select(select, opts).eq('period_id', f.periodId)

  if (f.status) q = q.eq('status', f.status)
  if (f.pkg) q = q.eq('package', f.pkg)
  if (f.freq) q = q.eq('payment_freq', f.freq)
  if (f.emptySharingAccount) q = q.eq('wallet_balance', 0)
  if (f.atRisk) q = q.eq('is_at_risk', true)
  if (f.feeExempt) q = q.eq('is_fee_exempt', true)

  // Name anywhere, NRIC by its TAIL — the last 4 digits are what survives masking,
  // and they are what an analyst reads off a form. The value is quoted so that
  // punctuation inside a name cannot be read as filter syntax.
  if (f.q) q = q.or(`full_name.ilike."%${f.q}%",nric.ilike."%${f.q}"`)

  return q
}

/* =================================================================
   CSV EXPORT (server action, colocated)
   ================================================================= */

const CSV_HEADERS = [
  'Period',
  'Name',
  'NRIC',
  'Age',
  'Gender',
  'Status',
  'Package',
  'Payment frequency',
  'Sharing Account (RM)',
  'Fee-exempt',
  'Referrer',
  'Account owner',
  'Joined',
]

/**
 * A text cell. Note the leading apostrophe on anything starting with = + - @ tab:
 * a member whose name or referrer begins with '=' would otherwise be interpreted as
 * a FORMULA the moment the file is opened in Excel. This is the standard CSV
 * injection guard, and it is applied only to text — numbers keep their minus sign.
 */
function text(v: string | null | undefined): string {
  if (v == null || v === '') return ''
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /["\n\r,]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

const numeric = (v: number | null | undefined) => (v == null ? '' : String(v))

function compare(a: MemberRow, b: MemberRow, sort: SortKey, dir: 'asc' | 'desc'): number {
  const av = a[sort]
  const bv = b[sort]
  // NULLS LAST in both directions — an unknown value is not a small one.
  if (av == null && bv == null) return a.membership_id - b.membership_id
  if (av == null) return 1
  if (bv == null) return -1

  const cmp =
    typeof av === 'number' && typeof bv === 'number'
      ? av - bv
      : String(av).localeCompare(String(bv), 'en-MY')

  return (dir === 'asc' ? cmp : -cmp) || a.membership_id - b.membership_id
}

/**
 * Export the CURRENT filtered view, as the CURRENT user.
 *
 * It re-parses the same query string the page was rendered from and reuses
 * buildQuery(), so the file cannot drift from what is on screen. It reads
 * mart.v_member through supabaseServer() — the caller's own RLS, the caller's own
 * NRIC masking. supabaseAdmin() would defeat both and is never used here.
 *
 * Keyset, not offset: see the note at the top of the file.
 */
async function exportCsv(query: string): Promise<ExportResult> {
  'use server'

  try {
    const sb = await supabaseServer()
    const sp = new URLSearchParams(query)

    // Trust nothing from the query string, including the month. If it is not a
    // month we actually hold, fall back to the latest one we do.
    const requested = Number(sp.get('period'))
    const found = await loadPeriods(sb)
    if (!found.ok) {
      return { ok: false, error: 'Could not read the snapshot calendar, so nothing was exported.' }
    }
    if (found.periods.length === 0) {
      return { ok: false, error: 'No snapshot has been loaded yet.' }
    }

    const period =
      found.periods.find((p) => p.period_id === requested) ?? found.periods[0]

    const f = parseFilters(sp, period.period_id)

    const rows: MemberRow[] = []
    let cursor = 0

    // `<=`, not `<`: landing exactly on the cap is not proof that anything was cut
    // off. One more chunk settles it, so the "your export was truncated" warning is
    // only ever shown when rows really were left behind.
    while (rows.length <= EXPORT_CAP) {
      const { data, error } = await buildQuery(sb, f, ROW_COLUMNS)
        .gt('membership_id', cursor)
        .order('membership_id', { ascending: true })
        .limit(EXPORT_CHUNK)
        .returns<MemberRow[]>()

      // A partial export is worse than none: it looks complete. Refuse it.
      if (error) return { ok: false, error: `The export query failed: ${error.message}` }
      if (!data || data.length === 0) break

      rows.push(...data)
      cursor = data[data.length - 1].membership_id

      if (data.length < EXPORT_CHUNK) break
    }

    const capped = rows.length > EXPORT_CAP
    const out = rows.slice(0, EXPORT_CAP)
    out.sort((a, b) => compare(a, b, f.sort, f.dir))

    const lines = [CSV_HEADERS.join(',')]
    for (const r of out) {
      lines.push(
        [
          text(period.label),
          text(r.full_name),
          text(r.nric), // masked upstream unless the caller is an admin
          numeric(r.age_at_period),
          text(r.gender),
          text(r.status_label),
          text(r.package),
          text(r.payment_freq),
          numeric(r.wallet_balance),
          r.is_fee_exempt ? 'Yes' : 'No',
          text(r.referrer),
          text(r.account_owner),
          text(r.joined_at?.slice(0, 10)),
        ].join(','),
      )
    }

    const stamp = new Date().toISOString().slice(0, 10)
    return {
      ok: true,
      csv: lines.join('\r\n'),
      filename: `wekongsi-members-${period.label}-${stamp}.csv`,
      rows: out.length,
      capped,
    }
  } catch {
    // supabaseServer() throws when the environment is not configured; anything else
    // here is equally fatal to the file. Never hand back half a spreadsheet.
    return { ok: false, error: 'The export could not be built. Reload and try again.' }
  }
}

/* =================================================================
   Periods
   ================================================================= */

/**
 * "The calendar is empty" and "the calendar could not be read" are different facts and
 * they need different words. PostgREST reports failure in `error` rather than throwing,
 * so swallowing it and falling through to `data ?? []` would tell an operator that no
 * snapshot has been imported — and invite them to re-import one — at the exact moment
 * the query merely timed out or was refused. Make the failure a value the caller must
 * handle, the same way the count queries below do.
 */
type PeriodsResult = { ok: true; periods: PeriodOption[] } | { ok: false; message: string }

async function loadPeriods(sb: Sb): Promise<PeriodsResult> {
  const { data, error } = await sb
    .schema('mart')
    .from('v_timeline')
    .select('period_id, label, period_month')
    .eq('state', 'loaded')
    .order('period_month', { ascending: false })
    .limit(600) // one row per month: fifty years of calendar, safely under the 1000 cap
    .returns<{ period_id: number; label: string; period_month: string }[]>()

  if (error) return { ok: false, message: error.message }

  return {
    ok: true,
    periods: (data ?? [])
      .filter((p): p is { period_id: number; label: string; period_month: string } =>
        Number.isInteger(p.period_id),
      )
      .map((p) => ({ period_id: p.period_id, label: p.label })),
  }
}

/* =================================================================
   Page
   ================================================================= */

export default async function ExplorerPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const raw = await searchParams
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') sp.set(k, v)
    else if (Array.isArray(v) && v[0] !== undefined) sp.set(k, v[0])
  }

  // Tell "no env" apart from "the query failed" up front. Inferring one from the
  // other conflates a setup problem with a data problem, and they need different words.
  const configured = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
  )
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

  let sb: Sb
  try {
    sb = await supabaseServer()
  } catch {
    return (
      <Shell>
        <EmptyState title="Not connected to Supabase">
          The Supabase environment variables are incomplete. Fill in <Code>.env.local</Code> and
          reload.
        </EmptyState>
      </Shell>
    )
  }

  const found = await loadPeriods(sb)
  if (!found.ok) {
    return (
      <Shell>
        <EmptyState title="Could not read the snapshot calendar">
          The list of loaded months did not come back, so this screen cannot say which snapshots
          exist — and it will not guess. Reload the page.
          <ErrorDetail message={found.message} />
        </EmptyState>
      </Shell>
    )
  }

  const periods = found.periods
  if (periods.length === 0) {
    return (
      <Shell>
        <EmptyState title="No snapshot has been loaded yet">
          The explorer reads whichever monthly snapshots have been imported. There are none
          yet.{' '}
          <Link href="/import" className="font-semibold text-primary hover:underline">
            Import a snapshot
          </Link>
          .
        </EmptyState>
      </Shell>
    )
  }

  // Default to the LATEST loaded month, and pin it into the URL we hand to every link
  // below so that sorting or paging can never silently drop it.
  const requested = Number(sp.get('period'))
  const period = periods.find((p) => p.period_id === requested) ?? periods[0]
  const f = parseFilters(sp, period.period_id)

  // The CANONICAL view state, rebuilt from the parsed filters rather than echoed
  // back from the request. `?status=Bogus` is dropped by the parser, so it must not
  // survive in the links either — otherwise the filter bar, the table and the export
  // would each be reading a slightly different URL. Everything downstream (sort
  // links, the pager, the export action) derives from this one string.
  const base = new URLSearchParams()
  base.set('period', String(period.period_id))
  if (f.status) base.set('status', f.status)
  if (f.pkg) base.set('package', f.pkg)
  if (f.freq) base.set('freq', f.freq)
  if (f.q) base.set('q', f.q)
  if (f.emptySharingAccount) base.set('empty', '1')
  if (f.atRisk) base.set('risk', '1')
  if (f.feeExempt) base.set('exempt', '1')
  if (f.sort !== 'full_name' || f.dir !== 'asc') {
    base.set('sort', f.sort)
    base.set('dir', f.dir)
  }
  if (f.page > 1) base.set('page', String(f.page))

  // COUNT FIRST, then fetch the page — the two cannot go in one Promise.all, because
  // the count is what tells us whether the requested page EXISTS.
  //
  // `?page=` is user input like any other, and it is the one filter that cannot be
  // validated against a closed set — only against the size of the result. An
  // unvalidated page is not merely cosmetic:
  //   - page=200 of a 125-page month asks for .range(9950, 9999), gets nothing back,
  //     and the empty-state branch then blames the user's PERMISSIONS ("you may not
  //     have member-level access") for what is really a stale link — while the Pager,
  //     which lives in the other branch, isn't rendered, so there is no way back.
  //   - page=1e21 passes Number.isInteger, so it would reach .range(5e22, ...) — a
  //     deep OFFSET on a seven-table join, i.e. exactly the 8-second-budget hazard the
  //     export takes such care to avoid.
  // Counting first means an out-of-range page is redirected to the last real one
  // BEFORE any .range() is built, and the shared link heals itself into a canonical URL.
  //
  // Counts come from count queries, not from rows: summing 18,000 rows in JS to print
  // one number would burn the entire 8-second budget to say "6,214".
  const [totalRes, activeRes] = await Promise.all([
    buildQuery(sb, f, '*', { count: 'exact', head: true }),
    buildQuery(sb, f, '*', { count: 'exact', head: true }).eq('status', 'Active'),
  ])

  // PostgREST reports failure in `error` and does NOT throw, so letting it fall through
  // to `count ?? 0` would print a confident "0 active" at the exact moment we lost the
  // ability to count — a financial screen stating a falsehood.
  const countFailure = totalRes.error ?? activeRes.error
  if (countFailure) return <ReadFailed message={countFailure.message} />

  const total = totalRes.count ?? 0
  const active = activeRes.count ?? 0
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE))

  if (f.page > lastPage) {
    const fixed = new URLSearchParams(base)
    if (lastPage > 1) fixed.set('page', String(lastPage))
    else fixed.delete('page')
    redirect(`/explorer?${fixed.toString()}`)
  }

  const from = (f.page - 1) * PAGE_SIZE

  const rowsRes = await buildQuery(sb, f, ROW_COLUMNS)
    .order(f.sort, { ascending: f.dir === 'asc', nullsFirst: false })
    // membership_id is unique within a period (the snapshot PK is
    // (membership_id, period_id)), so this tiebreak makes the sort TOTAL. Without
    // it, two members on the same wallet_balance can swap places between page 2
    // and page 3 — and a row can be shown twice, or never.
    .order('membership_id', { ascending: true })
    .range(from, from + PAGE_SIZE - 1)
    .returns<MemberRow[]>()

  if (rowsRes.error) return <ReadFailed message={rowsRes.error.message} />

  const rows = rowsRes.data ?? []
  const shownFrom = total === 0 ? 0 : from + 1
  const shownTo = Math.min(from + PAGE_SIZE, total)

  return (
    <Shell>
      <ExplorerFilters
        periods={periods}
        query={base.toString()}
        statuses={[...STATUSES]}
        packages={[...PACKAGES]}
        freqs={[...FREQS]}
        exportAction={exportCsv}
        exportCap={EXPORT_CAP}
        resultCount={total}
      />

      {/* SUMMARY — the answer to the filter, before the evidence for it. */}
      <div className="mb-4 mt-7 flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
          <h2 className="text-lg font-semibold tracking-tight text-primary">{period.label}</h2>
          <span className="tnum inline-flex items-center rounded-pill bg-surface-alt px-3 py-1 text-xs font-semibold text-ink">
            {num(total)} {total === 1 ? 'member' : 'members'}
          </span>
          <span className="tnum inline-flex items-center gap-1.5 rounded-pill bg-nav-active-bg px-3 py-1 text-xs font-semibold text-nav-active-fg">
            <span aria-hidden className="h-1.5 w-1.5 rounded-pill bg-nav-active-fg" />
            {num(active)} active
          </span>
          {hasNarrowing(f) && (
            <span className="inline-flex items-center rounded-pill border border-line px-3 py-1 text-xs font-medium text-muted">
              filtered
            </span>
          )}
        </div>

        {total > 0 && (
          <p className="tnum text-xs text-muted">
            Showing {num(shownFrom)}–{num(shownTo)} of {num(total)}
          </p>
        )}
      </div>

      {rows.length === 0 ? (
        <EmptyState title="No members match these filters">
          {hasNarrowing(f) ? (
            <>
              Nothing in {period.label} matches. Widen the filters, or clear them to see the
              whole month.
            </>
          ) : (
            <>
              {period.label} has no member records you can read. If you know this month was
              imported, your account may not have member-level access — aggregate screens will
              still work. Ask an administrator.
            </>
          )}
        </EmptyState>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <thead className="bg-surface-alt">
              <tr>
                <SortTh col="full_name" f={f} base={base}>
                  Name
                </SortTh>
                <Th>NRIC</Th>
                <SortTh col="age_at_period" f={f} base={base} numeric>
                  Age
                </SortTh>
                <Th>Gender</Th>
                <Th>Status</Th>
                <Th>Package</Th>
                <Th>Payment</Th>
                <SortTh col="wallet_balance" f={f} base={base} numeric>
                  Sharing Account
                </SortTh>
                <Th>Fee-exempt</Th>
                <Th>Referrer</Th>
                <Th>Account owner</Th>
                <SortTh col="joined_at" f={f} base={base}>
                  Joined
                </SortTh>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.membership_id} className="transition-colors hover:bg-surface-alt">
                  <Td className="font-medium text-ink">{r.full_name ?? '—'}</Td>

                  <Td>
                    <NricCell value={r.nric} revealed={r.nric_is_revealed} />
                  </Td>

                  <Td numeric>{r.age_at_period ?? '—'}</Td>
                  <Td className="text-muted">{r.gender ?? '—'}</Td>

                  <Td>
                    <Badge tone={statusTone(r)}>{r.status_label}</Badge>
                  </Td>

                  <Td className="capitalize">{r.package ?? '—'}</Td>
                  <Td className="text-muted">{freqLabel(r.payment_freq)}</Td>

                  <Td numeric className={r.wallet_balance ? 'font-medium text-ink' : 'text-muted'}>
                    {money(r.wallet_balance)}
                  </Td>

                  <Td>
                    {r.is_fee_exempt ? (
                      <Badge tone="info">Exempt</Badge>
                    ) : (
                      <span className="text-faint">—</span>
                    )}
                  </Td>

                  <Td className="text-muted">
                    <Truncated value={r.referrer} />
                  </Td>
                  <Td className="text-muted">
                    <Truncated value={r.account_owner} />
                  </Td>
                  <Td className="whitespace-nowrap text-muted">{date(r.joined_at)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>

          <Pager
            base={base}
            page={f.page}
            lastPage={lastPage}
            shownFrom={shownFrom}
            shownTo={shownTo}
            total={total}
          />
        </Card>
      )}

      <p className="mt-4 max-w-3xl text-xs leading-relaxed text-muted">
        One row per membership per month — this is {period.label} only, not a running total. A
        member who left and rejoined has two memberships and appears twice across months. Test
        accounts are excluded in the database.
      </p>
    </Shell>
  )
}

/* =================================================================
   Presentational bits
   ================================================================= */

function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <PageHeader
        title="Data Explorer"
        subtitle="The member base as it stood in a single monthly snapshot. Filter it, sort it, and share the URL — every choice below is in the link."
      />
      {children}
    </>
  )
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-md bg-surface-alt px-1.5 py-0.5 font-mono text-xs text-ink">
      {children}
    </code>
  )
}

/** The raw PostgREST message, kept but demoted — it is for the operator, not the reader. */
function ErrorDetail({ message }: { message: string }) {
  return (
    <span className="mt-3 block rounded-md border border-danger/25 bg-danger/5 px-3 py-2 font-mono text-xs text-danger">
      {message}
    </span>
  )
}

/** A query came back with an error. Show nothing rather than a partial member base. */
function ReadFailed({ message }: { message: string }) {
  return (
    <Shell>
      <EmptyState title="Could not read the member data">
        The query did not complete, so this screen is showing nothing rather than a partial view
        of the member base.
        <ErrorDetail message={message} />
      </EmptyState>
    </Shell>
  )
}

const FREQ_LABEL: Record<string, string> = {
  MONTHLY: 'Monthly',
  QUARTERLY: 'Quarterly',
  ANNUALLY: 'Annually',
}
const freqLabel = (v: string | null) => (v ? (FREQ_LABEL[v] ?? v) : '—')

/**
 * NRIC, as the database handed it over.
 *
 * A masked value is rendered as a deliberate object — a mono chip with a lock on it —
 * rather than as a string that happens to have dots in it. The distinction matters:
 * "•••••••-••-4821" with no explanation reads like corrupted or missing data, and the
 * next question is always "is the import broken?". The chip says: this is intact, it
 * is withheld, and the last four digits you can see are the ones you can search on.
 */
function NricCell({ value, revealed }: { value: string | null; revealed: boolean }) {
  if (!value) return <span className="text-faint">—</span>

  if (revealed) {
    return <span className="font-mono text-xs tracking-tight text-ink">{fmtNric(value)}</span>
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-pill bg-surface-alt px-2 py-0.5 ring-1 ring-inset ring-line"
      title="Masked in the database. Only admins can see a full NRIC — searching the last 4 digits still works."
    >
      <LockIcon />
      <span className="font-mono text-xs tracking-tight text-ink">{fmtNric(value)}</span>
    </span>
  )
}

function LockIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      className="h-3 w-3 shrink-0 text-primary"
      role="img"
      aria-label="Masked"
    >
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  )
}

/** A sortable column header. Sorting is a navigation, so it is a link, not a button. */
function SortTh({
  col,
  f,
  base,
  numeric = false,
  children,
}: {
  col: SortKey
  f: Filters
  base: URLSearchParams
  numeric?: boolean
  children: ReactNode
}) {
  const active = f.sort === col
  const nextDir = active && f.dir === 'asc' ? 'desc' : 'asc'

  const next = new URLSearchParams(base)
  next.set('sort', col)
  next.set('dir', nextDir)
  next.delete('page') // a new sort invalidates the old page number

  return (
    <Th numeric={numeric}>
      <Link
        href={`/explorer?${next.toString()}`}
        scroll={false}
        title={`Sort by ${SORTS[col]}, ${nextDir === 'asc' ? 'ascending' : 'descending'}`}
        className={`inline-flex items-center gap-1 rounded-pill transition-colors hover:text-ink ${
          active ? 'text-primary' : ''
        }`}
      >
        {numeric && <Caret dir={f.dir} shown={active} />}
        {children}
        {!numeric && <Caret dir={f.dir} shown={active} />}
      </Link>
    </Th>
  )
}

/** Direction is shown only on the column actually sorted — an arrow on every header is noise. */
function Caret({ dir, shown }: { dir: 'asc' | 'desc'; shown: boolean }) {
  if (!shown) return <span className="w-2.5" aria-hidden />
  return (
    <span aria-hidden className="text-[9px] leading-none text-primary">
      {dir === 'asc' ? '▲' : '▼'}
    </span>
  )
}

/**
 * Referrer and account owner are free text and can be long. Clamp the column so one
 * pathological value cannot stretch the table, and keep the full string in a tooltip.
 * The title has to sit on a span, not on <Td> — Td takes no arbitrary attributes and
 * it is not this screen's file to change.
 */
function Truncated({ value }: { value: string | null }) {
  if (!value) return <span className="text-faint">—</span>
  return (
    <span className="block max-w-40 truncate" title={value}>
      {value}
    </span>
  )
}

function Pager({
  base,
  page,
  lastPage,
  shownFrom,
  shownTo,
  total,
}: {
  base: URLSearchParams
  page: number
  lastPage: number
  shownFrom: number
  shownTo: number
  total: number
}) {
  if (lastPage <= 1) return null

  const href = (p: number) => {
    const next = new URLSearchParams(base)
    if (p <= 1) next.delete('page')
    else next.set('page', String(p))
    return `/explorer?${next.toString()}`
  }

  const live =
    'inline-flex h-8 items-center rounded-pill border border-line bg-surface px-4 text-xs font-semibold text-ink transition-colors hover:border-primary/40 hover:bg-surface-alt'
  const dead =
    'inline-flex h-8 cursor-not-allowed items-center rounded-pill border border-line-soft px-4 text-xs font-semibold text-faint'

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3.5">
      <p className="tnum text-xs text-muted">
        <span className="font-semibold text-ink">
          {num(shownFrom)}–{num(shownTo)}
        </span>{' '}
        of {num(total)}
        <span className="ml-2 text-muted">
          · page {num(page)} of {num(lastPage)}
        </span>
      </p>

      <div className="flex items-center gap-2">
        {page > 1 ? (
          <Link href={href(page - 1)} scroll={false} className={live} rel="prev">
            ← Prev
          </Link>
        ) : (
          <span className={dead} aria-disabled>
            ← Prev
          </span>
        )}
        {page < lastPage ? (
          <Link href={href(page + 1)} scroll={false} className={live} rel="next">
            Next →
          </Link>
        ) : (
          <span className={dead} aria-disabled>
            Next →
          </span>
        )}
      </div>
    </div>
  )
}

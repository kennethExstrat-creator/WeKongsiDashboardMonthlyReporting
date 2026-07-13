'use client'

import { usePathname, useRouter } from 'next/navigation'
import { useState, useTransition } from 'react'

import { Button, Card } from '@/components/ui'
import { num } from '@/lib/format'

/**
 * The Data Explorer's filter bar.
 *
 * Every control writes to the URL and nothing else. There is no local filter state to
 * fall out of sync, the back button undoes a filter, and a view is a shareable link.
 *
 * It takes the current query string as a PROP rather than calling useSearchParams().
 * That is deliberate: useSearchParams() forces the nearest Suspense boundary to bail
 * out to client-side rendering, and it would give this component a second, subtly
 * different source of truth from the one the server just rendered the table against.
 * The server owns the parse; this component only ever proposes the next URL.
 *
 * VISUAL: one bar. Selects and toggles are pills; whatever is actually narrowing the
 * view is restated underneath as a removable chip, so "why am I looking at 41 rows"
 * is answered without re-reading four dropdowns.
 */

export type PeriodOption = { period_id: number; label: string }

export type ExportResult =
  | { ok: true; csv: string; filename: string; rows: number; capped: boolean }
  | { ok: false; error: string }

export type ExportAction = (query: string) => Promise<ExportResult>

const FREQ_LABEL: Record<string, string> = {
  MONTHLY: 'Monthly',
  QUARTERLY: 'Quarterly',
  ANNUALLY: 'Annually',
}

const TOGGLES = [
  {
    key: 'risk',
    label: 'At risk',
    chip: 'At risk only',
    hint: 'Suspended or pending payment',
  },
  {
    key: 'empty',
    label: 'Empty Sharing Account',
    chip: 'Sharing Account is empty',
    hint: 'Balance is exactly RM0.00',
  },
  {
    key: 'exempt',
    label: 'Fee-exempt',
    chip: 'Fee-exempt only',
    hint: 'Not billed a membership fee',
  },
] as const

/** Pill geometry, shared by every control in the bar so they sit on one baseline. */
const CONTROL =
  'h-9 rounded-pill border border-line bg-surface text-sm text-ink transition-colors disabled:opacity-50 disabled:cursor-not-allowed'

export function ExplorerFilters({
  periods,
  query,
  statuses,
  packages,
  freqs,
  exportAction,
  exportCap,
  resultCount,
}: {
  periods: PeriodOption[]
  /** The canonical query string the server rendered this page from. */
  query: string
  statuses: string[]
  packages: string[]
  freqs: string[]
  exportAction: ExportAction
  exportCap: number
  resultCount: number
}) {
  const router = useRouter()
  const pathname = usePathname()
  const [navigating, startNavigation] = useTransition()

  const sp = new URLSearchParams(query)
  const get = (k: string) => sp.get(k) ?? ''

  // The search box is the one control that is not applied on every keystroke — it is
  // submitted. Firing a query per character would put the 8-second budget under load
  // for terms nobody has finished typing.
  //
  // It still has to follow the URL: "Clear filters", or the back button, must empty
  // the box. That is an ADJUSTMENT DURING RENDER, not an effect — React re-runs this
  // component immediately with the new state and never commits the stale frame, so
  // there is no flash and no cascading render. An effect here would be a strictly
  // worse version of the same thing, one paint later.
  const urlTerm = get('q')
  const [term, setTerm] = useState(urlTerm)
  const [syncedTerm, setSyncedTerm] = useState(urlTerm)
  if (urlTerm !== syncedTerm) {
    setSyncedTerm(urlTerm)
    setTerm(urlTerm)
  }

  const [exporting, startExport] = useTransition()
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportNote, setExportNote] = useState<string | null>(null)

  /** Propose the next URL. Any change to a filter invalidates the page number. */
  function apply(patch: Record<string, string | null>) {
    const next = new URLSearchParams(query)
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') next.delete(k)
      else next.set(k, v)
    }
    next.delete('page')
    startNavigation(() => router.push(`${pathname}?${next.toString()}`, { scroll: false }))
  }

  function reset() {
    const next = new URLSearchParams()
    const period = sp.get('period')
    if (period) next.set('period', period)
    startNavigation(() => router.push(`${pathname}?${next.toString()}`, { scroll: false }))
  }

  function download() {
    setExportError(null)
    setExportNote(null)

    startExport(async () => {
      // The action reads mart.v_member as this user, so it can be denied by RLS or
      // die on a missing environment. A rejection here would otherwise escape the
      // transition and take out the whole page through the error boundary — and
      // Next redacts server-action errors in production, so the user would be told
      // nothing at all.
      try {
        const res = await exportAction(query)
        if (!res.ok) {
          setExportError(res.error)
          return
        }

        // The BOM is what makes Excel read the file as UTF-8. Without it, every
        // name with a diacritic in it opens as mojibake.
        const blob = new Blob([`﻿${res.csv}`], { type: 'text/csv;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = res.filename
        document.body.appendChild(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(url)

        setExportNote(
          res.capped
            ? `Downloaded the first ${num(res.rows)} rows — this view is larger than the ${num(exportCap)}-row export limit. Narrow the filters to export the rest.`
            : `Downloaded ${num(res.rows)} ${res.rows === 1 ? 'row' : 'rows'}.`,
        )
      } catch {
        setExportError(
          'The export failed. You may have been signed out — reload the page and try again.',
        )
      }
    })
  }

  const busy = navigating || exporting
  const narrowed = ['status', 'package', 'freq', 'q', 'empty', 'risk', 'exempt'].some((k) =>
    sp.has(k),
  )

  /** Exactly what is narrowing the view, in the order the controls appear. */
  const chips: { key: string; label: string }[] = []
  if (sp.get('status')) chips.push({ key: 'status', label: `Status: ${sp.get('status')}` })
  if (sp.get('package')) {
    const p = sp.get('package') as string
    chips.push({ key: 'package', label: `Package: ${p.charAt(0).toUpperCase()}${p.slice(1)}` })
  }
  if (sp.get('freq')) {
    const fq = sp.get('freq') as string
    chips.push({ key: 'freq', label: `Payment: ${FREQ_LABEL[fq] ?? fq}` })
  }
  if (sp.get('q')) chips.push({ key: 'q', label: `Search: “${sp.get('q')}”` })
  for (const t of TOGGLES) {
    if (sp.get(t.key) === '1') chips.push({ key: t.key, label: t.chip })
  }

  return (
    <Card className={`p-4 transition-opacity sm:p-5 ${navigating ? 'opacity-60' : ''}`}>
      {/* ── ONE ROW: the controls ─────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-x-3 gap-y-4">
        <Field label="Month" hint="Loaded snapshots only">
          <Select
            value={get('period')}
            onChange={(v) => apply({ period: v })}
            disabled={busy}
            aria-label="Month"
          >
            {periods.map((p) => (
              <option key={p.period_id} value={String(p.period_id)}>
                {p.label}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Status">
          <Select
            value={get('status')}
            onChange={(v) => apply({ status: v })}
            disabled={busy}
            aria-label="Status"
          >
            <option value="">All statuses</option>
            {statuses.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Package">
          <Select
            value={get('package')}
            onChange={(v) => apply({ package: v })}
            disabled={busy}
            aria-label="Package"
          >
            <option value="">All packages</option>
            {packages.map((p) => (
              <option key={p} value={p}>
                {p.charAt(0).toUpperCase() + p.slice(1)}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Payment">
          <Select
            value={get('freq')}
            onChange={(v) => apply({ freq: v })}
            disabled={busy}
            aria-label="Payment frequency"
          >
            <option value="">Any frequency</option>
            {freqs.map((fq) => (
              <option key={fq} value={fq}>
                {FREQ_LABEL[fq] ?? fq}
              </option>
            ))}
          </Select>
        </Field>

        {/* Search. The NRIC half of this matches the MASKED value, so an analyst can
            find a member by the last 4 digits without ever being shown a full NRIC. */}
        <Field label="Search" hint="Name, or the last 4 NRIC digits">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              apply({ q: term.trim() })
            }}
            className="flex items-center gap-2"
          >
            <div className="relative">
              <SearchIcon />
              <input
                type="search"
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                placeholder="e.g. Siti, or 4821"
                maxLength={60}
                disabled={busy}
                aria-label="Search by name or last 4 digits of NRIC"
                className={`${CONTROL} w-60 pl-9 pr-4 placeholder:text-faint focus:border-primary`}
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              disabled={busy}
              className="h-9 rounded-pill"
            >
              Search
            </Button>
          </form>
        </Field>

        <div className="ml-auto flex items-end gap-2">
          {narrowed && (
            <Button
              variant="ghost"
              onClick={reset}
              disabled={busy}
              className="h-9 rounded-pill"
            >
              Clear all
            </Button>
          )}
          <Button
            variant="primary"
            onClick={download}
            disabled={busy || resultCount === 0}
            className="h-9 rounded-pill"
            title={`Exports the current filtered view, up to ${num(exportCap)} rows`}
          >
            <DownloadIcon />
            {exporting ? 'Preparing…' : 'Export CSV'}
          </Button>
        </div>
      </div>

      {/* ── Pill toggles ──────────────────────────────────────────────── */}
      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line-soft pt-4">
        {TOGGLES.map((t) => {
          const on = sp.get(t.key) === '1'
          return (
            <button
              key={t.key}
              type="button"
              aria-pressed={on}
              title={t.hint}
              disabled={busy}
              onClick={() => apply({ [t.key]: on ? null : '1' })}
              className={`inline-flex h-8 items-center gap-1.5 rounded-pill px-3.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                on
                  ? 'bg-nav-active-bg text-nav-active-fg ring-1 ring-inset ring-nav-active-fg/25'
                  : 'border border-line bg-surface text-muted hover:bg-surface-alt hover:text-ink'
              }`}
            >
              {/* bg-faint, not bg-ink-300: the ink ramp is fixed hexes that do not
                  flip with the theme, so a #B4BCCB dot rendered BRIGHTER in dark
                  mode than the mint dot it is supposed to read as "off" against. */}
              <span
                aria-hidden
                className={`h-1.5 w-1.5 rounded-pill ${on ? 'bg-nav-active-fg' : 'bg-faint'}`}
              />
              {t.label}
            </button>
          )
        })}

        {/* text-muted, not text-faint. This is the PDPA notice; it is the one line
            on the screen that has to be readable before someone exports regulated
            member data, and text-faint (#8792A6) is 3.14:1 on white — below AA. */}
        <p className="ml-auto max-w-sm text-right text-xs leading-relaxed text-muted">
          Export writes the current filtered view, up to {num(exportCap)} rows. The file holds
          PDPA-regulated member data — NRIC stays masked unless you are an admin.
        </p>
      </div>

      {/* ── Active filters, restated as removable chips ───────────────── */}
      {chips.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted">Filtered by</span>
          {chips.map((c) => (
            <button
              key={c.key}
              type="button"
              disabled={busy}
              onClick={() => apply({ [c.key]: null })}
              aria-label={`Remove filter: ${c.label}`}
              className="group inline-flex h-7 max-w-xs items-center gap-1.5 rounded-pill border border-line bg-surface-alt pl-3 pr-2 text-xs font-medium text-ink transition-colors hover:border-primary/40 hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="truncate">{c.label}</span>
              <XIcon />
            </button>
          ))}
        </div>
      )}

      {exportError && (
        <p className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          {exportError}
        </p>
      )}
      {exportNote && !exportError && (
        <p className="mt-3 text-right text-xs text-muted">{exportNote}</p>
      )}
    </Card>
  )
}

/* ------------------------------------------------------------------ */

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-1.5 pl-1">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
          {label}
        </span>
        {hint && <span className="text-[11px] text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  )
}

/**
 * A pill select. `appearance-none` drops the native chevron, so we draw our own —
 * without it the control keeps a square OS-drawn arrow well of its own that reads as
 * a second, un-rounded box inside the pill.
 */
function Select({
  value,
  onChange,
  disabled,
  children,
  ...props
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  children: React.ReactNode
} & Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'>) {
  return (
    <div className="relative">
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className={`${CONTROL} appearance-none pl-4 pr-9 font-medium hover:bg-surface-alt focus:border-primary`}
        {...props}
      >
        {children}
      </select>
      <ChevronIcon />
    </div>
  )
}

/* --- glyphs. Inline so the bar carries no icon dependency. --- */

function ChevronIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="pointer-events-none absolute right-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

function SearchIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden
      className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

function DownloadIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="h-3.5 w-3.5"
    >
      <path d="M12 3v12" />
      <path d="m7 11 5 5 5-5" />
      <path d="M4 20h16" />
    </svg>
  )
}

/**
 * bg-line, not bg-ink-200/60. The ink ramp is a set of FIXED hexes that do not flip
 * with the theme, so in dark mode this was a near-white chip carrying a muted stroke
 * at 1.4:1 — an invisible × on the only control that removes a filter. bg-line
 * follows the theme: the stroke holds 4.11:1 light / 5.37:1 dark.
 */
function XIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      aria-hidden
      className="h-3.5 w-3.5 shrink-0 rounded-pill bg-line p-0.5 text-muted transition-colors group-hover:bg-primary group-hover:text-primary-fg"
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  )
}

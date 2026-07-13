'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useRef, useState, useTransition, type DragEvent, type ReactNode } from 'react'

import { Badge, Button, Card, Table, Td, Th, statusTone } from '@/components/ui'
import { bytes, dateTime, money, num } from '@/lib/format'
import { commitBatch, uploadAndPreview, type BatchPreview } from '@/lib/import/actions'

/**
 * THE IMPORT WIZARD.
 *
 * Three steps, and the contract between them is the point of the whole screen:
 * NOTHING REACHES core.* UNTIL A HUMAN CLICKS CONFIRM.
 *
 *   pick    — the file sits in the browser. No network.
 *   preview — the file is archived and landed in raw.*, and the DB has told us what
 *             it WOULD do. core.* is still untouched. This is the dry run.
 *   done    — the human said yes; transform_batch has run.
 *
 * Every call into the server actions is wrapped in try/catch. uploadAndPreview and
 * commitBatch REJECT (they do not return {ok:false}) when the caller is not an admin
 * and when SUPABASE_SERVICE_ROLE_KEY is missing — an unhandled rejection inside a
 * transition escapes to the nearest error boundary and takes the page down, which
 * would destroy the very error state we are trying to show.
 */

type Step =
  | { kind: 'pick' }
  | { kind: 'preview'; batchId: number; preview: BatchPreview }
  | { kind: 'done'; rowsLoaded: number; rowsRejected: number; label: string }

/**
 * The real file is ~10 MB. This is not a cosmetic sanity check: it is the client-side
 * half of the Server Action body limit, which is set to 32mb in next.config.ts. Above
 * that limit Next rejects the POST with a 413 BEFORE the action body runs — before the
 * admin check, before the header check — so the server never gets to explain itself and
 * the failure arrives here as an opaque rejection. Catching it here is the only place it
 * can be described accurately. THESE TWO NUMBERS MUST MOVE TOGETHER.
 */
const MAX_BYTES = 32 * 1024 * 1024

/* =================================================================
   Status semantics
   -----------------------------------------------------------------
   preview_batch returns status NAMES, not the is_paying/is_terminal/is_at_risk
   flags that v_member carries. So this screen — and only this screen — has to
   map name -> flags locally, then hand those flags to statusTone() so the colour
   logic still lives in exactly one place.

   An unrecognised name deliberately falls through to 'neutral' rather than being
   guessed at. A status we have never seen is precisely what `unknown_status`
   rejects exist to catch, and colouring it as if we understood it would be a lie.
   ================================================================= */

type Flags = { is_paying: boolean; is_terminal: boolean; is_at_risk: boolean }

const PAYING = ['active', 'reactivatingfromsuspended', 'reactivatingfromterminated']
const AT_RISK = ['suspended', 'pendingpayment']
const TERMINAL = ['probationrejected', 'refunded', 'terminated']

/** 'Pending Payment', 'pending_payment', 'PENDING PAYMENT' all collapse to one key. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '')

function flagsFor(status: string): Flags {
  const k = key(status)
  return {
    is_paying: PAYING.includes(k),
    is_terminal: TERMINAL.includes(k),
    is_at_risk: AT_RISK.includes(k),
  }
}

/* =================================================================
   Wizard
   ================================================================= */

export function ImportWizard() {
  const [file, setFile] = useState<File | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'pick' })
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const inputRef = useRef<HTMLInputElement>(null)
  const router = useRouter()

  function reset() {
    setFile(null)
    setStep({ kind: 'pick' })
    setError(null)
    if (inputRef.current) inputRef.current.value = ''
  }

  /** Client-side triage only. The server re-checks everything that matters. */
  function accept(f: File | undefined | null) {
    setError(null)
    if (!f) return

    // Any rejection below must also clear the <input>. Otherwise its value still holds
    // the rejected file, and re-picking that same file fires no `change` event — the
    // user corrects nothing, clicks the same file again, and the screen sits there
    // looking broken.
    const reject = (message: string) => {
      setError(message)
      if (inputRef.current) inputRef.current.value = ''
    }

    if (!f.name.toLowerCase().endsWith('.csv')) {
      reject(`“${f.name}” is not a .csv file. The monthly export is a CSV.`)
      return
    }
    if (f.size === 0) {
      reject(`“${f.name}” is empty.`)
      return
    }
    if (f.size > MAX_BYTES) {
      reject(
        `“${f.name}” is ${bytes(f.size)}, which is over the ${bytes(MAX_BYTES)} upload limit. ` +
          `The monthly export is around 10 MB — this looks like the wrong file.`,
      )
      return
    }
    setFile(f)
  }

  function upload() {
    if (!file) return
    setError(null)

    startTransition(async () => {
      const fd = new FormData()
      fd.set('file', file)
      try {
        const res = await uploadAndPreview(fd)
        if (!res.ok) {
          setError(res.error)
          return
        }
        setStep({ kind: 'preview', batchId: res.batchId, preview: res.preview })
      } catch {
        // Three different failures land here, and Next redacts server-action errors in
        // production, so the raw message cannot be trusted to tell them apart. Name all
        // three rather than guessing at one — an error that confidently blames the wrong
        // thing sends someone to check their permissions for an hour over a 413.
        //   · the POST exceeded the Server Action body limit (Next rejects it with a 413
        //     before the action runs at all — see MAX_BYTES / next.config.ts)
        //   · requireAdmin() threw — not signed in, or not an admin
        //   · supabaseAdmin() threw — SUPABASE_SERVICE_ROLE_KEY is missing on the server
        setError(
          'The upload could not be started, and nothing was uploaded. Either the file is too ' +
            'large to send, or you are not signed in as an admin, or the server is missing its ' +
            'service-role key.',
        )
      }
    })
  }

  function commit() {
    if (step.kind !== 'preview') return
    const { batchId, preview } = step
    setError(null)

    startTransition(async () => {
      try {
        const res = await commitBatch(batchId)
        if (!res.ok) {
          setError(res.error)
          return
        }
        setStep({
          kind: 'done',
          rowsLoaded: res.rowsLoaded,
          rowsRejected: res.rowsRejected,
          label: preview.period.label,
        })
        router.refresh() // the overview + calendar now say something different
      } catch {
        setError(
          'The import could not be committed. You may not be signed in as an admin, or the ' +
            'server is missing its service-role key. Nothing was written.',
        )
      }
    })
  }

  if (step.kind === 'done') {
    return <Done step={step} onAgain={reset} />
  }

  return (
    <div className="space-y-6">
      {error && <ErrorPanel message={error} onDismiss={() => setError(null)} />}

      {step.kind === 'pick' ? (
        <DropZone
          file={file}
          pending={pending}
          inputRef={inputRef}
          onPick={accept}
          onClear={reset}
          onUpload={upload}
        />
      ) : (
        <PreviewPanel
          preview={step.preview}
          batchId={step.batchId}
          pending={pending}
          onConfirm={commit}
          onCancel={reset}
        />
      )}
    </div>
  )
}

/* =================================================================
   STEP 1 — drop the file
   ================================================================= */

function DropZone({
  file,
  pending,
  inputRef,
  onPick,
  onClear,
  onUpload,
}: {
  file: File | null
  pending: boolean
  inputRef: React.RefObject<HTMLInputElement | null>
  onPick: (f: File | undefined | null) => void
  onClear: () => void
  onUpload: () => void
}) {
  const [over, setOver] = useState(false)

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    setOver(false)
    if (pending) return
    onPick(e.dataTransfer.files?.[0])
  }

  return (
    <Card>
      <div
        onDragOver={(e) => {
          e.preventDefault()
          if (!pending) setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={`m-3 rounded-md border-2 border-dashed px-6 py-10 text-center transition-colors ${
          over ? 'border-primary bg-surface-alt' : 'border-line bg-surface'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".csv,text/csv"
          className="sr-only"
          id="wk-import-file"
          disabled={pending}
          onChange={(e) => onPick(e.target.files?.[0])}
        />

        {!file ? (
          <>
            <p className="text-sm font-medium text-ink">Drop the monthly export here</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted">
              One CSV, one month. Around 10 MB and 18,000 rows — the whole member base as it
              stood at month end.
            </p>
            <label
              htmlFor="wk-import-file"
              className="mt-4 inline-flex cursor-pointer items-center justify-center gap-2 rounded-md border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-alt"
            >
              Choose a file
            </label>
          </>
        ) : (
          <>
            <p className="font-mono text-sm text-ink">{file.name}</p>
            <p className="tnum mt-1 text-sm text-muted">
              {bytes(file.size)}
              {file.lastModified > 0 && <> · modified {dateTime(new Date(file.lastModified).toISOString())}</>}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <Button onClick={onUpload} disabled={pending}>
                {pending && <Spinner />}
                {pending ? 'Reading the file…' : 'Check this file'}
              </Button>
              <Button variant="secondary" onClick={onClear} disabled={pending}>
                Choose a different file
              </Button>
            </div>

            <p className="mx-auto mt-4 max-w-md text-xs text-muted">
              {pending
                ? 'Validating the header, archiving the original and landing the rows. This takes a few seconds. Nothing has been written to the member data yet.'
                : 'This only produces a preview. Nothing is imported until you confirm it on the next step.'}
            </p>
          </>
        )}
      </div>
    </Card>
  )
}

/* =================================================================
   STEP 2 — the dry-run diff
   ================================================================= */

function PreviewPanel({
  preview,
  batchId,
  pending,
  onConfirm,
  onCancel,
}: {
  preview: BatchPreview
  batchId: number
  pending: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { period, rows, new_entities, status_breakdown, money: m, transitions, rejects } = preview

  return (
    <div className="space-y-6">
      {/* The banner that makes the promise. It stays at the top of the diff. */}
      <div className="rounded-md border border-line bg-surface-alt px-4 py-3">
        <p className="text-sm font-medium text-ink">
          Nothing has been imported yet. This is a dry run.
        </p>
        <p className="mt-0.5 text-sm text-muted">
          The file has been archived and its rows parsed, but the member data is unchanged.
          It stays that way until you press <strong className="text-ink">Confirm import</strong>.
        </p>
      </div>

      {period.already_loaded && <AlreadyLoaded period={period} />}

      {/* ---- What this file is ---- */}
      <Card>
        <PanelTitle
          title={`Period detected — ${period.label}`}
          note={`Batch #${batchId}`}
        />
        <dl className="grid gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Month">{period.label}</Field>
          <Field label="Retrieved at">{dateTime(period.retrieved_at)}</Field>
          <Field label="Compared against">
            {period.previous_period ?? <span className="text-muted">No earlier snapshot</span>}
          </Field>
          <Field label="Already loaded">
            {period.already_loaded ? (
              <Badge tone="risk">Yes — will be replaced</Badge>
            ) : (
              <Badge tone="info">No — new month</Badge>
            )}
          </Field>
        </dl>
      </Card>

      {/* ---- The counts ---- */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        <Tile label="Rows in file" value={num(rows.in_file)} />
        <Tile label="Will load" value={num(rows.will_load)} tone="good" />
        <Tile
          label="Rejected"
          value={num(rows.rejected)}
          tone={rows.rejected > 0 ? 'bad' : 'default'}
          hint={rows.rejected > 0 ? 'Kept with a reason' : 'None'}
        />
        <Tile
          label="New people"
          value={num(new_entities.people)}
          hint={`${num(new_entities.memberships)} new memberships`}
        />
        <Tile
          label="Sharing Account total"
          value={money(m.total_wallet_balance)}
          hint="Across this snapshot"
        />
        <Tile label="Fee-exempt members" value={num(m.fee_exempt_members)} />
      </div>

      {/* ---- Transitions: the money panel ---- */}
      <Transitions rows={transitions} previous={period.previous_period} label={period.label} />

      {/* ---- Status breakdown ---- */}
      <Card>
        <PanelTitle
          title={`Status breakdown — ${period.label}`}
          note="The member base as this file describes it"
        />
        {status_breakdown && status_breakdown.length > 0 ? (
          <StatusTable rows={status_breakdown} total={rows.will_load} />
        ) : (
          <Note>No status breakdown was produced for this file.</Note>
        )}
      </Card>

      {/* ---- Rejects ---- */}
      {rejects.length > 0 && (
        <Card>
          <PanelTitle
            title="Rows that will be rejected"
            note="Set aside, never guessed at — each is kept with its reason and its original line"
          />
          <Table>
            <thead>
              <tr>
                <Th>Reason</Th>
                <Th numeric>Rows</Th>
              </tr>
            </thead>
            <tbody>
              {[...rejects]
                .sort((a, b) => b.count - a.count)
                .map((r) => (
                  <tr key={r.reason}>
                    <Td>
                      <Badge tone="risk">{r.reason}</Badge>
                    </Td>
                    <Td numeric className="text-danger">
                      {num(r.count)}
                    </Td>
                  </tr>
                ))}
            </tbody>
          </Table>
        </Card>
      )}

      {/* ---- The decision ---- */}
      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-5">
        <Button onClick={onConfirm} disabled={pending}>
          {pending && <Spinner />}
          {pending ? 'Importing…' : `Confirm import — ${period.label}`}
        </Button>
        <Button variant="secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <p className="text-xs text-muted">
          {period.already_loaded
            ? `Confirming replaces the ${period.label} snapshot in place. Re-running the same file changes nothing.`
            : 'Confirming writes the rows above into the member data. It can be rolled back from Import History.'}
        </p>
      </div>
    </div>
  )
}

/** The month is already in the database. Loud, but not alarming — this is safe. */
function AlreadyLoaded({ period }: { period: BatchPreview['period'] }) {
  return (
    <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3">
      <p className="text-sm font-semibold text-ink">
        {period.label} is already loaded
        {period.replaces_row_count != null && (
          <> with {num(period.replaces_row_count)} rows</>
        )}
        .
      </p>
      <p className="mt-1 text-sm text-ink/90">
        Confirming will <strong>replace</strong> that month with the contents of this file. The
        snapshot is keyed on (membership, month), so this is a swap and not a duplicate — the
        row count for {period.label} will be whatever this file says, not the sum of both. That
        is safe and repeatable, but if this is not the file you meant to load, cancel now.
      </p>
    </div>
  )
}

/* =================================================================
   Transitions — what actually changed about people
   ================================================================= */

function Transitions({
  rows,
  previous,
  label,
}: {
  rows: BatchPreview['transitions']
  previous: string | null
  label: string
}) {
  if (!rows || rows.length === 0) {
    return (
      <Card>
        <PanelTitle title="Status transitions" />
        <Note>
          {previous
            ? `No membership changed status between ${previous} and ${label}.`
            : 'No previous snapshot to compare against. This is the earliest month in the database, so there is nothing to diff it with.'}
        </Note>
      </Card>
    )
  }

  const sorted = [...rows].sort((a, b) => b.count - a.count)
  const worsened = sorted.filter((r) => {
    const f = flagsFor(r.to)
    return f.is_terminal || f.is_at_risk
  })
  const leaving = worsened.reduce((n, r) => (flagsFor(r.to).is_terminal ? n + r.count : n), 0)
  const atRisk = worsened.reduce((n, r) => (flagsFor(r.to).is_at_risk ? n + r.count : n), 0)

  return (
    <Card>
      <PanelTitle
        // `previous` is nullable. Interpolating it straight into the template would put
        // the literal string "null" in a heading on the screen that authorises a write.
        title={
          previous ? `Status transitions — ${previous} → ${label}` : `Status transitions — ${label}`
        }
        note={`${num(sorted.length)} distinct ${sorted.length === 1 ? 'movement' : 'movements'}`}
      />

      {(leaving > 0 || atRisk > 0) && (
        <div className="flex flex-wrap gap-x-6 gap-y-1 border-b border-line bg-surface-alt px-4 py-2.5 text-sm">
          {leaving > 0 && (
            <span className="text-muted">
              <strong className="tnum text-danger">{num(leaving)}</strong> moved to a terminal
              status
            </span>
          )}
          {atRisk > 0 && (
            <span className="text-muted">
              <strong className="tnum text-warning">{num(atRisk)}</strong> moved to an at-risk
              status
            </span>
          )}
        </div>
      )}

      <Table>
        <thead>
          <tr>
            <Th>From</Th>
            <Th>To</Th>
            <Th numeric>Memberships</Th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => {
            const to = flagsFor(r.to)
            // The tone is decided by where the membership LANDED. Where it came from
            // is context; where it ended up is the news.
            const rowCls = to.is_terminal
              ? 'bg-danger/5'
              : to.is_at_risk
                ? 'bg-warning/5'
                : undefined
            const countCls = to.is_terminal
              ? 'font-medium text-danger'
              : to.is_at_risk
                ? 'font-medium text-warning'
                : undefined

            return (
              <tr key={`${r.from}→${r.to}`} className={rowCls}>
                <Td>
                  <Badge tone={statusTone(flagsFor(r.from))}>{r.from}</Badge>
                </Td>
                <Td>
                  <span className="mr-2 select-none text-muted" aria-hidden>
                    →
                  </span>
                  <Badge tone={statusTone(to)}>{r.to}</Badge>
                </Td>
                <Td numeric className={countCls}>
                  {num(r.count)}
                </Td>
              </tr>
            )
          })}
        </tbody>
      </Table>
    </Card>
  )
}

/* =================================================================
   Status breakdown
   ================================================================= */

function StatusTable({
  rows,
  total,
}: {
  rows: { status: string; count: number }[]
  total: number
}) {
  const sorted = [...rows].sort((a, b) => b.count - a.count)
  const sum = sorted.reduce((n, r) => n + r.count, 0)

  return (
    <Table>
      <thead>
        <tr>
          <Th>Status</Th>
          <Th numeric>Members</Th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((r) => (
          <tr key={r.status}>
            <Td>
              <Badge tone={statusTone(flagsFor(r.status))}>{r.status}</Badge>
            </Td>
            <Td numeric>{num(r.count)}</Td>
          </tr>
        ))}
        <tr>
          <Td className="font-medium">Total</Td>
          <Td numeric className="font-medium">
            {num(sum || total)}
          </Td>
        </tr>
      </tbody>
    </Table>
  )
}

/* =================================================================
   STEP 3 — committed
   ================================================================= */

function Done({
  step,
  onAgain,
}: {
  step: Extract<Step, { kind: 'done' }>
  onAgain: () => void
}) {
  return (
    <Card className="p-6">
      <Badge tone="active">Imported</Badge>
      <h2 className="mt-3 text-lg font-semibold text-ink">
        {step.label} is now in the reporting data.
      </h2>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        The original file is archived and every rejected row has been kept with its reason. If
        this turns out to be the wrong file, the batch can be rolled back exactly — the fact
        table carries its batch id.
      </p>

      <div className="mt-5 grid max-w-md grid-cols-2 gap-4">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted">Rows loaded</div>
          <div className="tnum mt-1 text-3xl font-semibold text-success">
            {num(step.rowsLoaded)}
          </div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted">
            Rows rejected
          </div>
          <div
            className={`tnum mt-1 text-3xl font-semibold ${
              step.rowsRejected > 0 ? 'text-danger' : 'text-ink'
            }`}
          >
            {num(step.rowsRejected)}
          </div>
        </div>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Link
          href="/explorer"
          className="inline-flex items-center justify-center gap-2 rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-fg transition-colors hover:bg-primary-hover"
        >
          Open the member explorer
        </Link>
        {step.rowsRejected > 0 && (
          <Link
            href="/import/history"
            className="text-sm font-medium text-danger underline underline-offset-2 hover:no-underline"
          >
            Review the {num(step.rowsRejected)} rejected{' '}
            {step.rowsRejected === 1 ? 'row' : 'rows'}
          </Link>
        )}
        <Button variant="secondary" onClick={onAgain}>
          Import another month
        </Button>
      </div>
    </Card>
  )
}

/* =================================================================
   Errors
   -----------------------------------------------------------------
   Three of these are worth recognising by shape, because the right response to
   each is different:
     · header drift  — the export changed. THE most important error in the system.
                       Long, and worth every line: render it as a block, not a toast.
     · duplicate     — not really a failure. Nothing is wrong; nothing to do.
     · everything else — say it plainly and let the user retry.
   ================================================================= */

function ErrorPanel({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  const isDrift = message.startsWith('The export format has changed.')
  const isDuplicate = message.startsWith('This exact file was already imported')

  if (isDrift) return <HeaderDrift message={message} onDismiss={onDismiss} />

  if (isDuplicate) {
    return (
      <div className="rounded-md border border-line bg-surface-alt px-4 py-3">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-semibold text-ink">This file has already been imported</p>
            <p className="mt-1 max-w-3xl text-sm text-muted">{message}</p>
            <Link
              href="/import/history"
              className="mt-2 inline-block text-sm font-medium text-primary underline underline-offset-2 hover:no-underline"
            >
              View import history
            </Link>
          </div>
          <Dismiss onClick={onDismiss} />
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-md border border-danger/30 bg-danger/10 px-4 py-3">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm font-semibold text-danger">The file was not imported</p>
          <p className="mt-1 max-w-3xl text-sm text-ink">{message}</p>
        </div>
        <Dismiss onClick={onDismiss} />
      </div>
    </div>
  )
}

/**
 * HEADER DRIFT. The upstream export has already silently changed format once, and a
 * column that moves is not a cosmetic problem: it loads real values into the wrong
 * field and every number downstream is then confidently wrong. So this refuses to be
 * a one-line red banner. The message arrives as one long sentence-joined string from
 * checkHeaders(); we split it back into the lines it was assembled from.
 */
function HeaderDrift({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  // "The export format has changed. Missing column(s): a, b. New/renamed column(s): c.
  //  Nothing was imported. Confirm what changed upstream …"
  const missing = /Missing column\(s\): (.+?)\.(?: |$)/.exec(message)?.[1]
  const renamed = /New\/renamed column\(s\): (.+?)\.(?: |$)/.exec(message)?.[1]
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)

  return (
    <div className="overflow-hidden rounded-md border border-danger/40 bg-surface">
      <div className="flex items-start justify-between gap-4 border-b border-danger/30 bg-danger/10 px-4 py-3">
        <div>
          <Badge tone="terminal">Import stopped</Badge>
          <h2 className="mt-2 text-base font-semibold text-ink">The export format has changed</h2>
          <p className="mt-1 max-w-3xl text-sm text-ink">
            The header row of this file does not match the format WeKongsi has been exporting.
            Nothing was imported.
          </p>
        </div>
        <Dismiss onClick={onDismiss} />
      </div>

      <div className="space-y-4 px-4 py-4">
        {(missing || renamed) && (
          <div className="grid gap-4 sm:grid-cols-2">
            {missing && (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Columns that have gone
                </h3>
                <ul className="mt-2 space-y-1">
                  {list(missing).map((c) => (
                    <li key={c} className="font-mono text-xs text-danger">
                      − {c}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {renamed && (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Columns we do not recognise
                </h3>
                <ul className="mt-2 space-y-1">
                  {list(renamed).map((c) => (
                    <li key={c} className="font-mono text-xs text-warning">
                      + {c}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="rounded-md border border-line bg-surface-alt px-3 py-2.5">
          <p className="text-sm text-muted">
            <strong className="text-ink">Why this is refused rather than worked around.</strong>{' '}
            A column that has been renamed or reordered does not fail loudly on its own — it
            loads the wrong values into the right-looking field, and every figure built on top of
            it is then wrong with total confidence. This export has silently changed format
            before. A failed import you can see beats a successful one that lied.
          </p>
          <p className="mt-2 text-sm text-muted">
            <strong className="text-ink">What to do.</strong> Confirm with whoever owns the export
            what changed and why. If the change is real and permanent, the header contract in{' '}
            <code className="font-mono text-xs text-ink">src/lib/import/schema.ts</code> has to be
            updated to match before this month can be loaded — and it must be loaded, because the
            source system keeps no history.
          </p>
        </div>

        <details>
          <summary className="cursor-pointer text-xs font-medium text-muted underline underline-offset-2">
            Show the raw message
          </summary>
          <p className="mt-2 whitespace-pre-wrap rounded-md border border-line bg-surface-alt px-3 py-2 font-mono text-xs leading-relaxed text-ink">
            {message}
          </p>
        </details>
      </div>
    </div>
  )
}

/* =================================================================
   Small shared bits
   ================================================================= */

function Dismiss({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 rounded px-1 text-sm font-medium text-muted hover:text-ink"
    >
      Dismiss
    </button>
  )
}

function PanelTitle({ title, note }: { title: string; note?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      {note && <p className="text-xs text-muted">{note}</p>}
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted">{label}</dt>
      <dd className="mt-1 text-sm text-ink">{children}</dd>
    </div>
  )
}

/** Same shape as <Stat>, but without the Card — these sit in their own grid. */
function Tile({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: 'default' | 'good' | 'warn' | 'bad'
}) {
  const toneCls = {
    default: 'text-ink',
    good: 'text-success',
    warn: 'text-warning',
    bad: 'text-danger',
  }[tone]

  return (
    <Card className="p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-muted">{label}</div>
      <div className={`tnum mt-1.5 text-2xl font-semibold ${toneCls}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-muted">{hint}</div>}
    </Card>
  )
}

function Note({ children }: { children: ReactNode }) {
  return <p className="px-4 py-4 text-sm text-muted">{children}</p>
}

function Spinner() {
  return (
    <span
      aria-hidden
      className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent opacity-70"
    />
  )
}

import Link from 'next/link'

import { RollbackButton } from '@/components/RollbackButton'
import { Badge, Button, Card, EmptyState, PageHeader, Table, Td, Th } from '@/components/ui'
import { bytes, dateTime, num } from '@/lib/format'

import {
  downloadArchive,
  listBatches,
  listRejects,
  type BatchRow,
  type BatchState,
  type DownloadErrorCode,
  type RejectRow,
} from './actions'

export const dynamic = 'force-dynamic'

type Tone = 'active' | 'risk' | 'terminal' | 'neutral' | 'info'

const STATE_TONE: Record<BatchState, Tone> = {
  committed: 'active',
  failed: 'terminal',
  rolled_back: 'neutral',
  ready: 'info',
  validating: 'info',
  uploaded: 'info',
}

const STATE_LABEL: Record<BatchState, string> = {
  committed: 'Committed',
  failed: 'Failed',
  rolled_back: 'Rolled back',
  ready: 'Ready',
  validating: 'Validating',
  uploaded: 'Uploaded',
}

/**
 * Why a row was refused, in one sentence, for someone who does not write SQL.
 * The transform quarantines rather than guesses — a row it cannot read with
 * certainty is set aside, never filed under a best guess.
 */
const REJECT_REASON: Record<string, string> = {
  phantom_period:
    'The month written on this row is not the month this file is for, so loading it would file a member under the wrong month.',
  nric_unparseable:
    'The NRIC on this row could not be read as 12 digits, so this person cannot be identified reliably.',
  no_created_at:
    'The row has no readable join date, so it cannot be tied to a specific enrolment episode.',
  unknown_status:
    'The status on this row is not one of the known member statuses — most likely a new status was added upstream and nobody told us.',
}

const reasonHelp = (reason: string) =>
  REJECT_REASON[reason] ??
  'This row was set aside during the transform. See the detail and the original row below.'

/**
 * The page owns this wording, not the query string. downloadArchive can only send
 * back a code from a closed set, so a crafted ?error= link cannot paint arbitrary
 * text into the banner below — an unknown code falls through to a generic line.
 */
const DOWNLOAD_ERROR: Record<DownloadErrorCode, string> = {
  denied: 'Only admins can download archived source files.',
  invalid: 'That batch no longer exists.',
  no_archive: 'That batch has no archived file — it predates the archive, or it never landed.',
  failed: 'Could not create a download link. Please try again.',
}

function downloadErrorMessage(code: string | undefined): string | null {
  if (!code) return null
  return DOWNLOAD_ERROR[code as DownloadErrorCode] ?? 'Could not download that file.'
}

/** raw.import_batch stores a date; the UI wants the month, not the 1st of it. */
function monthLabel(d: string | null): string {
  if (!d) return '—'
  return new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString('en-MY', {
    month: 'short',
    year: 'numeric',
  })
}

export default async function ImportHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ batch?: string; error?: string }>
}) {
  const params = await searchParams
  const selectedId = Number(params.batch)
  const selected = Number.isInteger(selectedId) && selectedId > 0 ? selectedId : null
  const downloadError = downloadErrorMessage(params.error)

  const batches = await listBatches()

  return (
    <div>
      <PageHeader
        title="Import History"
        subtitle={
          <>
            Every batch ever uploaded — including the ones that failed or were rolled back.
            Each row the transform refused is kept with the reason and the original CSV line,
            so nothing disappears quietly.
          </>
        }
      />

      {downloadError && (
        <div className="mb-6 rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm font-medium text-danger shadow-soft">
          {downloadError}
        </div>
      )}

      {!batches.ok ? (
        <EmptyState title="Import history is unavailable">
          {batches.error} Import history reads the archive of uploaded files, so it is
          restricted to admins.
        </EmptyState>
      ) : batches.data.length === 0 ? (
        <EmptyState title="Nothing has been imported yet">
          Once a monthly snapshot is uploaded it will appear here, with its row counts,
          rejects and archived original.{' '}
          <Link href="/import" className="font-semibold text-primary hover:underline">
            Import a snapshot
          </Link>
          .
        </EmptyState>
      ) : (
        <>
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-5 py-4">
              <h2 className="text-base font-semibold text-primary">Batches</h2>
              {/* text-muted, not text-faint: this is the PDPA notice standing between an
                  admin and a file of full NRICs and medical remarks. text-faint
                  (#8792A6) is 3.14:1 on white — below AA, and unreadable is not a
                  property this particular sentence is allowed to have. */}
              <p className="max-w-md text-xs leading-relaxed text-muted">
                Downloads contain PDPA-regulated member data — full NRIC, name and medical
                remarks. Links are signed and expire in 60 seconds.
              </p>
            </div>

            <Table>
              <thead className="bg-surface-alt">
                <tr>
                  <Th numeric>#</Th>
                  <Th>File</Th>
                  <Th>Period</Th>
                  <Th>State</Th>
                  <Th numeric>Rows in</Th>
                  <Th numeric>Loaded</Th>
                  <Th numeric>Rejected</Th>
                  <Th numeric>Size</Th>
                  <Th>Uploaded</Th>
                  <Th>Committed</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {batches.data.map((b) => (
                  <BatchTableRow key={b.batch_id} batch={b} selected={selected === b.batch_id} />
                ))}
              </tbody>
            </Table>
          </Card>

          {selected !== null && (
            <div id="rejects" className="mt-6 scroll-mt-20">
              <RejectsPanel
                batchId={selected}
                batch={batches.data.find((b) => b.batch_id === selected) ?? null}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function BatchTableRow({ batch: b, selected }: { batch: BatchRow; selected: boolean }) {
  const rejected = b.rows_rejected ?? 0
  const period = monthLabel(b.period_month)

  return (
    <tr
      className={
        selected ? 'bg-surface-alt' : 'transition-colors hover:bg-surface-alt'
      }
    >
      <Td numeric>
        <span className="text-muted">{b.batch_id}</span>
      </Td>

      <Td>
        <span className="font-mono text-xs text-ink">{b.file_name}</span>
        {b.error_text && (
          <p className="mt-0.5 max-w-md text-xs text-danger">{b.error_text}</p>
        )}
      </Td>

      <Td>{period}</Td>

      <Td>
        <Badge tone={STATE_TONE[b.state] ?? 'neutral'}>
          {STATE_LABEL[b.state] ?? b.state}
        </Badge>
      </Td>

      <Td numeric>{num(b.rows_in_file)}</Td>
      <Td numeric>{num(b.rows_loaded)}</Td>

      <Td numeric>
        {rejected > 0 ? (
          <Link
            href={selected ? '/import/history' : `/import/history?batch=${b.batch_id}#rejects`}
            className="tnum inline-flex items-center rounded-pill border border-danger/25 bg-danger/5 px-2.5 py-0.5 text-xs font-semibold text-danger transition-colors hover:bg-danger/10"
          >
            {num(rejected)}
          </Link>
        ) : (
          <span className="text-muted">{num(b.rows_rejected ?? 0)}</span>
        )}
      </Td>

      <Td numeric>{bytes(b.file_bytes)}</Td>
      <Td>
        <span className="text-xs text-muted">{dateTime(b.uploaded_at)}</span>
      </Td>
      <Td>
        <span className="text-xs text-muted">{dateTime(b.committed_at)}</span>
      </Td>

      <Td>
        <div className="flex items-start justify-end gap-2">
          {b.storage_path && (
            <form action={downloadArchive}>
              <input type="hidden" name="batch_id" value={b.batch_id} />
              <Button
                variant="secondary"
                title="Signed link, expires in 60 seconds"
                className="h-8 rounded-pill text-xs"
              >
                Download
              </Button>
            </form>
          )}
          {b.state === 'committed' && (
            <RollbackButton
              batchId={b.batch_id}
              periodLabel={period}
              rowsLoaded={b.rows_loaded}
            />
          )}
        </div>
      </Td>
    </tr>
  )
}

async function RejectsPanel({ batchId, batch }: { batchId: number; batch: BatchRow | null }) {
  const rejects = await listRejects(batchId)

  if (!rejects.ok) {
    return (
      <EmptyState title={`Could not load rejected rows for batch #${batchId}`}>
        {rejects.error}
      </EmptyState>
    )
  }

  if (rejects.data.length === 0) {
    return (
      <EmptyState title={`Batch #${batchId} rejected nothing`}>
        Every row in this file was loaded.
      </EmptyState>
    )
  }

  // Summarise by reason first — the shape of the damage before the detail of it.
  const byReason = new Map<string, number>()
  for (const r of rejects.data) {
    byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1)
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-primary">
            Rejected rows — batch #{batchId}
            {batch && <span className="ml-2 font-mono text-xs text-muted">{batch.file_name}</span>}
          </h2>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
            These rows were <strong className="font-semibold text-ink">not</strong> loaded. The
            transform sets aside anything it cannot read with certainty rather than guessing.
          </p>
        </div>
        <Link
          href="/import/history"
          className="inline-flex h-8 shrink-0 items-center rounded-pill border border-line bg-surface px-3.5 text-xs font-semibold text-muted transition-colors hover:bg-surface-alt hover:text-ink"
        >
          Close
        </Link>
      </div>

      <div className="grid gap-4 border-b border-line bg-surface-alt px-5 py-4 sm:grid-cols-2">
        {[...byReason.entries()].map(([reason, count]) => (
          <div key={reason} className="flex items-start gap-2.5">
            <Badge tone="risk">{reason}</Badge>
            <div className="min-w-0">
              <div className="tnum text-sm font-semibold text-ink">
                {num(count)} {count === 1 ? 'row' : 'rows'}
              </div>
              <p className="text-xs leading-relaxed text-muted">{reasonHelp(reason)}</p>
            </div>
          </div>
        ))}
      </div>

      <Table>
        <thead className="bg-surface-alt">
          <tr>
            <Th numeric>Line</Th>
            <Th>Reason</Th>
            <Th>Detail</Th>
            <Th>Original CSV row</Th>
          </tr>
        </thead>
        <tbody>
          {rejects.data.map((r) => (
            <tr key={r.reject_id} className="transition-colors hover:bg-surface-alt">
              <Td numeric>
                <span className="text-muted">{r.line_no ?? '—'}</span>
              </Td>
              <Td>
                <Badge tone="risk">{r.reason}</Badge>
              </Td>
              <Td>
                <span className="font-mono text-xs text-ink">{r.detail ?? '—'}</span>
                <p className="mt-1 max-w-md text-xs text-muted">{reasonHelp(r.reason)}</p>
              </Td>
              <Td>
                <PayloadDetails payload={r.payload} />
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>

      {rejects.data.length >= 500 && (
        <p className="border-t border-line px-5 py-3.5 text-xs text-muted">
          Showing the first 500 rejected rows. Download the archived original to see the
          rest.
        </p>
      )}
    </Card>
  )
}

/** The verbatim CSV row, as landed. Collapsed by default — it is wide and it is PDPA data. */
function PayloadDetails({ payload }: { payload: RejectRow['payload'] }) {
  const entries = Object.entries(payload).filter(
    ([, v]) => v !== null && v !== undefined && String(v).trim() !== '',
  )

  if (entries.length === 0) return <span className="text-muted">—</span>

  return (
    <details className="group">
      <summary className="inline-flex cursor-pointer items-center rounded-pill border border-line bg-surface px-3 py-1 text-xs font-semibold text-primary transition-colors hover:bg-surface-alt group-open:text-muted">
        Show original row
      </summary>
      <dl className="mt-2 max-w-xl divide-y divide-line-soft rounded-lg border border-line bg-surface-alt">
        {entries.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[10rem_1fr] gap-2 px-2.5 py-1.5">
            <dt className="truncate text-xs text-muted">{k}</dt>
            <dd className="break-words font-mono text-xs text-ink">{String(v)}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

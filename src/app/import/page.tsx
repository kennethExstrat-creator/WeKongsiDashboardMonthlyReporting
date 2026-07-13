import Link from 'next/link'
import type { ReactNode } from 'react'

import { ImportWizard } from '@/components/ImportWizard'
import { Card, PageHeader } from '@/components/ui'

/**
 * IMPORT — the only way data gets into this system, and the only screen that can
 * lose it.
 *
 * The page itself is a Server Component that touches nothing: no Supabase call, so
 * there is no "not configured" path to crash down. Every privileged operation lives
 * behind the two server actions the wizard calls, and both re-check admin server-side
 * — this screen is not the access control, it is only the explanation.
 *
 * The explainer is not decoration. Jan–May 2026 are gone forever because someone did
 * not know the first fact was true, and no one is going to read a wiki page before
 * dropping a CSV. It goes where the decision is made.
 */

export const metadata = {
  title: 'Import · WeKongsi Reporting',
}

export default function ImportPage() {
  return (
    <>
      <PageHeader
        title="Import a monthly snapshot"
        subtitle={
          <>
            Upload the monthly member export. You will see exactly what it would change —
            row counts, new members, and every status movement since the previous month —
            before anything is written. Nothing touches the member data until you confirm it.
          </>
        }
        action={
          <Link
            href="/import/history"
            className="inline-flex h-9 shrink-0 items-center rounded-pill border border-line bg-surface px-4 text-sm font-semibold text-ink transition-colors hover:border-primary/40 hover:bg-surface-alt"
          >
            Import history
          </Link>
        }
      />

      <ImportWizard />

      <section className="mt-10">
        <h2 className="mb-3 text-base font-semibold text-primary">How importing works</h2>

        <Card className="p-6">
          <ul className="grid gap-6 md:grid-cols-2">
            <Fact
              tile="wk-amber"
              tone="danger"
              icon={<WarnIcon />}
              title="A month you do not import is a month you lose."
            >
              The source system keeps <strong>no history</strong>. It can only ever export the
              member base <em>as it is right now</em> — there is no way to ask it for a month
              that has passed. If a monthly export is not downloaded and imported, that month
              does not exist and never will.{' '}
              <strong>That is exactly how January to May 2026 were lost.</strong> Nothing in this
              application can recover them.{' '}
              <Link href="/calendar" className="font-semibold text-primary hover:underline">
                See which months are loaded
              </Link>
              .
            </Fact>

            <Fact
              tile="wk-mint"
              icon={<RepeatIcon />}
              title="Importing the same file twice changes nothing."
            >
              The snapshot is keyed on{' '}
              <code className="rounded-md bg-surface-alt px-1.5 py-0.5 font-mono text-xs text-ink">
                (membership, month)
              </code>
              , so re-loading a month overwrites it in place rather than doubling it. An exact
              re-upload of a file already committed is refused outright. If you are unsure
              whether June was imported, the safe answer is to import it again.
            </Fact>

            <Fact
              tile="wk-sky"
              icon={<ArchiveIcon />}
              title="The original file is archived forever."
            >
              Every upload is gzipped and stored before a single row is parsed — including the
              ones that fail. The archive is what lets a bad import be re-examined months later,
              and it is why a failed import is never a lost month.
            </Fact>

            <Fact
              tile="wk-lilac"
              icon={<QuarantineIcon />}
              title="Every rejected row is kept, with its reason."
            >
              The transform quarantines rather than guesses. A row it cannot read with certainty
              — an unparseable NRIC, a month that contradicts the file&rsquo;s own header, a
              status nobody has seen before — is set aside with the reason and the original CSV
              line, and is visible in{' '}
              <Link href="/import/history" className="font-semibold text-primary hover:underline">
                Import History
              </Link>
              . A row is never filed under a best guess.
            </Fact>

            <Fact
              tile="wk-mint"
              icon={<UndoIcon />}
              title="A committed import can be rolled back exactly."
            >
              The fact table carries the batch id of the import that wrote each row, so undoing
              a batch is a precise operation, not a best-effort cleanup.{' '}
              <strong>Importing is reversible. Not importing is not.</strong>
            </Fact>
          </ul>
        </Card>
      </section>
    </>
  )
}

/* ------------------------------------------------------------------ */

function Fact({
  title,
  children,
  icon,
  tile,
  tone = 'default',
}: {
  title: string
  children: ReactNode
  icon: ReactNode
  /** One of the pastel gradient tiles. */
  tile: 'wk-mint' | 'wk-sky' | 'wk-lilac' | 'wk-amber'
  tone?: 'default' | 'danger'
}) {
  return (
    <li className="flex gap-3.5">
      <span
        aria-hidden
        className={`${tile} flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
          tone === 'danger' ? 'text-danger' : 'text-primary'
        }`}
      >
        {icon}
      </span>
      <div className="wk-prose">
        <p>
          <strong className={tone === 'danger' ? 'text-danger' : undefined}>{title}</strong>{' '}
          {children}
        </p>
      </div>
    </li>
  )
}

/* --- glyphs --- */

const ICON = 'h-4.5 w-4.5'

function WarnIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={ICON}
    >
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  )
}

function RepeatIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={ICON}
    >
      <path d="M4 9a5 5 0 0 1 5-5h11" />
      <path d="m17 1 3 3-3 3" />
      <path d="M20 15a5 5 0 0 1-5 5H4" />
      <path d="m7 23-3-3 3-3" />
    </svg>
  )
}

function ArchiveIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={ICON}
    >
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M10 12h4" />
    </svg>
  )
}

function QuarantineIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={ICON}
    >
      <path d="M4 5h16" />
      <path d="M6 5v14a1 1 0 0 0 1 1h6" />
      <path d="M17 14v7M13.5 17.5h7" />
      <path d="M9 9h6" />
    </svg>
  )
}

function UndoIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={ICON}
    >
      <path d="M3 8h11a6 6 0 0 1 0 12H8" />
      <path d="m7 4-4 4 4 4" />
    </svg>
  )
}

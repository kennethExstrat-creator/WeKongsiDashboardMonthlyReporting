'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'

import { rollbackBatch } from '@/lib/import/actions'
import { Button } from '@/components/ui'
import { num } from '@/lib/format'

/**
 * Rollback is destructive and cannot be undone from the UI, so it is deliberately
 * two clicks: the first only arms it and explains exactly what will happen. No
 * window.confirm() — it's unstyled, easy to muscle-memory through, and says nothing
 * useful about the consequences.
 */
export function RollbackButton({
  batchId,
  periodLabel,
  rowsLoaded,
}: {
  batchId: number
  periodLabel: string
  rowsLoaded: number | null
}) {
  const [armed, setArmed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const router = useRouter()

  function confirm() {
    setError(null)
    startTransition(async () => {
      // rollbackBatch REJECTS rather than returning {ok:false} on the paths that
      // matter most: requireAdmin() throws when you are not signed in or not an
      // admin, and the service-role client throws when its key is missing.
      // Without this catch the rejection escapes the transition and takes out the
      // whole page via the nearest error boundary — and in production Next.js
      // redacts server-action errors anyway, so the user would learn nothing.
      try {
        const res = await rollbackBatch(batchId)
        if (!res.ok) {
          setError(res.error)
          setArmed(false)
          return
        }
        setArmed(false)
        router.refresh()
      } catch {
        setError('Roll back failed. You may not be signed in as an admin — reload and try again.')
        setArmed(false)
      }
    })
  }

  if (!armed) {
    return (
      <div className="flex flex-col items-end gap-1">
        <Button variant="danger" onClick={() => setArmed(true)} disabled={pending}>
          Roll back
        </Button>
        {error && <p className="max-w-56 text-right text-xs text-danger">{error}</p>}
      </div>
    )
  }

  return (
    <div className="w-64 rounded-md border border-danger/40 bg-danger/5 p-3 text-left">
      <p className="text-xs font-semibold text-danger">
        Roll back batch #{batchId}?
      </p>
      <p className="mt-1 text-xs leading-relaxed text-ink">
        This deletes{' '}
        {rowsLoaded == null ? 'every' : <>the {num(rowsLoaded)}</>} snapshot{' '}
        {rowsLoaded === 1 ? 'row' : 'rows'} this batch loaded for{' '}
        <strong>{periodLabel}</strong>, and removes that month from the calendar.
      </p>
      <p className="mt-1.5 text-xs leading-relaxed text-muted">
        Member and membership records are intentionally <strong>kept</strong> — a person
        first seen in this batch may already be referenced by another month. The archived
        CSV is kept too, so the batch can be re-imported.
      </p>

      <div className="mt-2.5 flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={() => setArmed(false)} disabled={pending}>
          Cancel
        </Button>
        <Button variant="danger" onClick={confirm} disabled={pending}>
          {pending ? 'Rolling back…' : 'Yes, roll back'}
        </Button>
      </div>
    </div>
  )
}

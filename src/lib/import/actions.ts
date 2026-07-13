'use server'

import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import Papa from 'papaparse'
import { revalidatePath } from 'next/cache'

import { supabaseAdmin, supabaseServer } from '@/lib/supabase/server'
import { HEADER_TO_COLUMN, checkHeaders } from './schema'

const RAW_INSERT_CHUNK = 1000 // PostgREST default row cap; stay under it

export type PreviewResult =
  | { ok: false; error: string }
  | { ok: true; batchId: number; preview: BatchPreview }

export type BatchPreview = {
  ok: boolean
  period: {
    label: string
    month: string
    retrieved_at: string | null
    already_loaded: boolean
    replaces_row_count: number | null
    previous_period: string | null
  }
  rows: { in_file: number; will_load: number; rejected: number }
  new_entities: { people: number; memberships: number }
  status_breakdown: { status: string; count: number }[] | null
  money: { total_wallet_balance: number; fee_exempt_members: number }
  transitions: { from: string; to: string; count: number }[] | null
  rejects: { reason: string; count: number }[]
}

/** Only admins import. Checked server-side; the UI is not the control. */
async function requireAdmin() {
  const sb = await supabaseServer()
  const {
    data: { user },
  } = await sb.auth.getUser()
  if (!user) throw new Error('Not signed in.')

  // NB: core.profile, not public.profile. Every table in this app lives in a named
  // schema; an unqualified .from() silently targets `public`, which is empty — so
  // this guard would throw for everyone, including real admins.
  const { data: profile } = await sb
    .schema('core')
    .from('profile')
    .select('role')
    .eq('user_id', user.id)
    .maybeSingle()

  if (profile?.role !== 'admin') {
    throw new Error('Only admins can import data.')
  }
  return user
}

/**
 * Stage 1 — land the file and show what it WOULD do. Writes nothing to core.
 *
 * Steps:
 *   1. strict header check (the export is known to drift)
 *   2. sha256 -> refuse an exact re-upload
 *   3. archive the original, gzipped, to Storage — kept forever
 *   4. land every row verbatim into raw.member_export_raw
 *   5. dry-run preview
 */
export async function uploadAndPreview(formData: FormData): Promise<PreviewResult> {
  const user = await requireAdmin()
  const file = formData.get('file')

  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: 'No file provided.' }
  }

  const buf = Buffer.from(await file.arrayBuffer())
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const admin = supabaseAdmin()

  // Refuse an identical file we've already committed. This is the cheap guard
  // against the classic "did I already import June?" double-load.
  const { data: dupe } = await admin
    .schema('raw')
    .from('import_batch')
    .select('batch_id, file_name, committed_at, state')
    .eq('file_sha256', sha256)
    .eq('state', 'committed')
    .maybeSingle()

  if (dupe) {
    return {
      ok: false,
      error:
        `This exact file was already imported on ` +
        `${new Date(dupe.committed_at as string).toLocaleString()} (batch #${dupe.batch_id}). ` +
        `Re-importing it would change nothing. If you meant to load a different month, check the file.`,
    }
  }

  // Parse. Everything stays a string — raw is all TEXT by design.
  const text = buf.toString('utf8').replace(/^﻿/, '')
  const parsed = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: 'greedy',
  })

  const headerCheck = checkHeaders(parsed.meta.fields ?? [])
  if (!headerCheck.ok) {
    return { ok: false, error: headerCheck.message }
  }
  if (parsed.data.length === 0) {
    return { ok: false, error: 'The file has headers but no data rows.' }
  }

  // Archive the original before we touch anything. 9.8 MB of CSV gzips to ~1.5 MB,
  // so 36 months of history is ~54 MB — comfortably inside the free 1 GB.
  const storagePath = `imports/${new Date().toISOString().slice(0, 10)}-${randomUUID()}.csv.gz`
  const { error: uploadErr } = await admin.storage
    .from('imports')
    .upload(storagePath, gzipSync(buf), {
      contentType: 'application/gzip',
      upsert: false,
    })
  if (uploadErr) {
    return { ok: false, error: `Could not archive the file: ${uploadErr.message}` }
  }

  const { data: batch, error: batchErr } = await admin
    .schema('raw')
    .from('import_batch')
    .insert({
      file_name: file.name,
      file_sha256: sha256,
      file_bytes: buf.length,
      storage_path: storagePath,
      state: 'validating',
      rows_in_file: parsed.data.length,
      uploaded_by: user.id,
    })
    .select('batch_id')
    .single()

  if (batchErr || !batch) {
    return { ok: false, error: `Could not create import batch: ${batchErr?.message}` }
  }
  const batchId = batch.batch_id as number

  // Land every row verbatim. line_no is 1-based on the DATA rows (header is line 1
  // in the file, so +2 gives the real line number if someone opens the CSV).
  const rows = parsed.data.map((row, i) => {
    const out: Record<string, string | number | null> = { batch_id: batchId, line_no: i + 2 }
    for (const [header, column] of Object.entries(HEADER_TO_COLUMN)) {
      const v = row[header]
      out[column] = v === undefined ? null : v
    }
    return out
  })

  for (let i = 0; i < rows.length; i += RAW_INSERT_CHUNK) {
    const { error } = await admin
      .schema('raw')
      .from('member_export_raw')
      .insert(rows.slice(i, i + RAW_INSERT_CHUNK))
    if (error) {
      await admin
        .schema('raw')
        .from('import_batch')
        .update({ state: 'failed', error_text: error.message })
        .eq('batch_id', batchId)
      return { ok: false, error: `Failed landing rows: ${error.message}` }
    }
  }

  const { data: preview, error: previewErr } = await admin.schema('core').rpc('preview_batch', {
    p_batch_id: batchId,
  })
  if (previewErr) {
    await admin
      .schema('raw')
      .from('import_batch')
      .update({ state: 'failed', error_text: previewErr.message })
      .eq('batch_id', batchId)
    return { ok: false, error: `Preview failed: ${previewErr.message}` }
  }

  const p = preview as BatchPreview
  if (!p.ok) {
    return { ok: false, error: (p as unknown as { error: string }).error }
  }

  await admin
    .schema('raw')
    .from('import_batch')
    .update({ state: 'ready' })
    .eq('batch_id', batchId)

  return { ok: true, batchId, preview: p }
}

/** Stage 2 — the human said yes. Transform into core. Idempotent + atomic. */
export async function commitBatch(batchId: number) {
  const user = await requireAdmin()
  const admin = supabaseAdmin()

  const { data, error } = await admin.schema('core').rpc('transform_batch', { p_batch_id: batchId })
  if (error) {
    await admin
      .schema('raw')
      .from('import_batch')
      .update({ state: 'failed', error_text: error.message })
      .eq('batch_id', batchId)
    return { ok: false as const, error: error.message }
  }

  const result = Array.isArray(data) ? data[0] : data
  await admin.schema('raw').rpc('prune_raw', { p_keep: 3 })
  await admin.schema('core').from('audit_log').insert({
    actor: user.id,
    action: 'batch_commit',
    target: String(batchId),
    detail: result,
  })

  revalidatePath('/import')
  revalidatePath('/explorer')
  revalidatePath('/')

  return {
    ok: true as const,
    rowsLoaded: result?.rows_loaded ?? 0,
    rowsRejected: result?.rows_rejected ?? 0,
  }
}

/** Undo. The fact table carries batch_id, so this is exact, not best-effort. */
export async function rollbackBatch(batchId: number) {
  const user = await requireAdmin()
  const admin = supabaseAdmin()

  const { error } = await admin.schema('core').rpc('rollback_batch', { p_batch_id: batchId })
  if (error) return { ok: false as const, error: error.message }

  await admin.schema('core').from('audit_log').insert({
    actor: user.id,
    action: 'batch_rollback',
    target: String(batchId),
  })

  revalidatePath('/import')
  revalidatePath('/explorer')
  revalidatePath('/')
  return { ok: true as const }
}

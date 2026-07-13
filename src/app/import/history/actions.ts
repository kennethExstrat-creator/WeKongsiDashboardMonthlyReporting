'use server'

import { redirect } from 'next/navigation'

import { supabaseAdmin, supabaseServer } from '@/lib/supabase/server'

/**
 * Read helpers for the `raw` schema.
 *
 * `raw` is not exposed to PostgREST and `authenticated` does not even have USAGE
 * on it (see 0004_rls_roles.sql). So the only way to read import history is the
 * service_role client — which bypasses RLS entirely.
 *
 * That makes every export in this file a hole in the security model unless it is
 * guarded. So each one re-checks the caller is an admin FIRST, server-side. The
 * UI is not the control; this is.
 */

export type BatchState =
  | 'uploaded'
  | 'validating'
  | 'ready'
  | 'committed'
  | 'failed'
  | 'rolled_back'

export type BatchRow = {
  batch_id: number
  file_name: string
  period_month: string | null
  state: BatchState
  rows_in_file: number | null
  rows_loaded: number | null
  rows_rejected: number | null
  file_bytes: number
  uploaded_at: string
  committed_at: string | null
  error_text: string | null
  storage_path: string | null
}

export type RejectRow = {
  reject_id: number
  line_no: number | null
  reason: string
  detail: string | null
  payload: Record<string, unknown>
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: string }

/** Rejects are normally a handful of rows. Cap the read so a pathological batch
 *  can't blow the page up (PostgREST caps at 1000 anyway). */
const REJECT_LIMIT = 500

/**
 * True only for a signed-in admin. Fails CLOSED: any error — not configured, not
 * signed in, no profile row, unreadable role — returns false.
 *
 * The role lives in core.profile and nowhere else (0004_rls_roles.sql). `core` is
 * exposed to PostgREST and the `profile_self` RLS rule lets a user read their own
 * row, so this resolves under the caller's own RLS — no service_role needed to
 * decide who is an admin.
 *
 * Always .schema('core'). An unqualified .from('profile') targets public.profile,
 * which does not exist, so the guard would silently fail closed for everyone —
 * including real admins. That bug shipped once here; don't reintroduce it.
 */
async function callerIsAdmin(): Promise<boolean> {
  try {
    const sb = await supabaseServer()
    const {
      data: { user },
    } = await sb.auth.getUser()
    if (!user) return false

    const { data, error } = await sb
      .schema('core')
      .from('profile')
      .select('role')
      .eq('user_id', user.id)
      .maybeSingle()

    if (error || !data) return false
    return (data as { role: string }).role === 'admin'
  } catch {
    return false
  }
}

const DENIED = 'Only admins can view import history.'

/** Every import batch ever attempted, newest first. Includes failed and rolled-back
 *  ones on purpose — the point of a history is that it does not tidy itself up. */
export async function listBatches(): Promise<Result<BatchRow[]>> {
  if (!(await callerIsAdmin())) return { ok: false, error: DENIED }

  try {
    const { data, error } = await supabaseAdmin()
      .schema('raw')
      .from('import_batch')
      .select(
        'batch_id, file_name, period_month, state, rows_in_file, rows_loaded, ' +
          'rows_rejected, file_bytes, uploaded_at, committed_at, error_text, storage_path',
      )
      .order('batch_id', { ascending: false })
      .limit(200)

    if (error) return { ok: false, error: error.message }
    return { ok: true, data: (data ?? []) as unknown as BatchRow[] }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Could not read import history.' }
  }
}

/** The rows a batch refused to load, and why. `payload` is the original CSV row. */
export async function listRejects(batchId: number): Promise<Result<RejectRow[]>> {
  if (!(await callerIsAdmin())) return { ok: false, error: DENIED }
  if (!Number.isInteger(batchId) || batchId <= 0) {
    return { ok: false, error: 'Invalid batch id.' }
  }

  try {
    const { data, error } = await supabaseAdmin()
      .schema('raw')
      .from('rejected_row')
      .select('reject_id, line_no, reason, detail, payload')
      .eq('batch_id', batchId)
      .order('line_no', { ascending: true })
      .limit(REJECT_LIMIT)

    if (error) return { ok: false, error: error.message }
    return { ok: true, data: (data ?? []) as unknown as RejectRow[] }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Could not read rejected rows.' }
  }
}

/**
 * A CLOSED set of failure codes. The download failure path travels back to the
 * page through the query string, and the query string is attacker-controllable —
 * anything we echo from there lands in an admin's browser. Round-tripping a raw
 * message would let a crafted link render arbitrary text inside the page's own
 * error banner (a tidy phishing surface: "Session expired, call 03-xxxx"), and
 * would splash verbatim Postgres/Storage errors into a URL. So the wire format is
 * a code from this union and nothing else; the page owns the wording, and an
 * unrecognised code renders a generic message.
 */
export type DownloadErrorCode = 'denied' | 'invalid' | 'no_archive' | 'failed'

type SignResult =
  | { ok: true; url: string; fileName: string }
  | { ok: false; code: DownloadErrorCode; error: string }

/**
 * Mint a 60-second signed URL for the archived original CSV (gzipped).
 *
 * The 'imports' bucket is private and must stay that way: these files contain
 * full NRICs, names and medical remarks. Short-lived, admin-only, minted server-side.
 */
async function signArchive(batchId: number): Promise<SignResult> {
  if (!(await callerIsAdmin())) {
    return { ok: false, code: 'denied', error: 'Only admins can download archived source files.' }
  }
  if (!Number.isInteger(batchId) || batchId <= 0) {
    return { ok: false, code: 'invalid', error: 'Invalid batch id.' }
  }

  try {
    const admin = supabaseAdmin()

    const { data: batch, error: batchErr } = await admin
      .schema('raw')
      .from('import_batch')
      .select('file_name, storage_path')
      .eq('batch_id', batchId)
      .maybeSingle()

    if (batchErr) return { ok: false, code: 'failed', error: batchErr.message }
    if (!batch) return { ok: false, code: 'invalid', error: `Batch #${batchId} does not exist.` }

    const { file_name, storage_path } = batch as { file_name: string; storage_path: string | null }
    if (!storage_path) {
      return { ok: false, code: 'no_archive', error: `Batch #${batchId} has no archived file.` }
    }

    // The archive is gzipped, so the download name carries the .gz.
    const fileName = `${file_name}.gz`
    const { data, error } = await admin.storage
      .from('imports')
      .createSignedUrl(storage_path, 60, { download: fileName })

    if (error || !data?.signedUrl) {
      return {
        ok: false,
        code: 'failed',
        error: error?.message ?? 'Could not create a download link.',
      }
    }
    return { ok: true, url: data.signedUrl, fileName }
  } catch (e) {
    return {
      ok: false,
      code: 'failed',
      error: e instanceof Error ? e.message : 'Could not create a download link.',
    }
  }
}

/** Admin-only signed URL for the archived original, for callers that want the URL itself. */
export async function createArchiveSignedUrl(
  batchId: number,
): Promise<Result<{ url: string; fileName: string }>> {
  const res = await signArchive(batchId)
  return res.ok
    ? { ok: true, data: { url: res.url, fileName: res.fileName } }
    : { ok: false, error: res.error }
}

/**
 * Form action wrapper: sign, then send the browser straight at the URL. The signed
 * URL carries Content-Disposition: attachment, so the file downloads and the page
 * stays put. Failures come back as a ?error= CODE rather than an error boundary.
 */
export async function downloadArchive(formData: FormData): Promise<void> {
  const batchId = Number(formData.get('batch_id'))

  const res = await signArchive(batchId)
  const target = res.ok ? res.url : `/import/history?error=${res.code}`

  redirect(target) // throws NEXT_REDIRECT — must stay outside any try/catch
}

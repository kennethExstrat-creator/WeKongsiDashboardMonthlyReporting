/**
 * One-off backfill of the three historical snapshots.
 *
 * THE CATCH THIS SOLVES
 * ---------------------
 * `Dataroom for Reporting - Member Data.csv` contains THREE months stacked in one
 * file (Nov-25, Dec-25, Jun-26). But the import pipeline — correctly — treats one
 * file as one month: it derives the period from the file and makes
 * (membership, period) the idempotency key.
 *
 * So we split the combined file by "Retrieving For Month" and load each month as
 * its own batch, through the SAME SQL functions the UI uses. The backfill is not a
 * special path; it is the normal path, run three times. That means if it works
 * here, it works in production, and vice versa.
 *
 * Usage:
 *   node scripts/backfill.mjs "data/Dataroom for Reporting - Member Data.csv"
 *
 * Requires .env.local with NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SECRET_KEY
 * (or the legacy SUPABASE_SERVICE_ROLE_KEY).
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

import { createClient } from '@supabase/supabase-js'
import Papa from 'papaparse'

import { HEADER_TO_COLUMN, checkHeaders } from '../src/lib/import/schema.ts'

// ---- env -------------------------------------------------------------------
for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SECRET_KEY in .env.local')
  process.exit(1)
}
const db = createClient(url, key, { auth: { persistSession: false } })

const CHUNK = 1000
const file = process.argv[2] ?? 'data/Dataroom for Reporting - Member Data.csv'

// ---- read + split ----------------------------------------------------------
console.log(`\nReading ${file}`)
const buf = readFileSync(file)
const text = buf.toString('utf8').replace(/^﻿/, '')

const parsed = Papa.parse(text, { header: true, skipEmptyLines: 'greedy' })
const headers = parsed.meta.fields ?? []

const check = checkHeaders(headers)
if (!check.ok) {
  console.error(`\n✗ ${check.message}`)
  process.exit(1)
}
console.log(`  ${parsed.data.length.toLocaleString()} rows, headers OK`)

// group by the month each row belongs to
const byMonth = new Map()
for (const row of parsed.data) {
  const m = (row['Retrieving For Month'] ?? '').trim()
  if (!m) continue
  if (!byMonth.has(m)) byMonth.set(m, [])
  byMonth.get(m).push(row)
}

// Oldest first. Order matters: the transform computes status transitions against
// the previous loaded period, so loading Jun-26 before Nov-25 would produce a
// correct-but-useless preview along the way.
const MONTH_ORDER = (label) => {
  const [mon, yy] = label.split('-')
  const mi = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(mon)
  return Number(yy) * 12 + mi
}
const months = [...byMonth.keys()].sort((a, b) => MONTH_ORDER(a) - MONTH_ORDER(b))

console.log(`\n  Found ${months.length} period(s) in this file:`)
for (const m of months) console.log(`    ${m.padEnd(8)} ${byMonth.get(m).length.toLocaleString()} rows`)

// ---- load each month as its own batch --------------------------------------
let totalLoaded = 0
let totalRejected = 0

for (const month of months) {
  const rows = byMonth.get(month)

  // A month with a single junk row (the 'Dec-99' phantom) is not a real snapshot.
  if (rows.length < 100) {
    console.log(`\n  ⊘ ${month}: only ${rows.length} row(s) — junk, not a real snapshot. Skipping.`)
    continue
  }

  console.log(`\n▸ ${month}`)

  // Rebuild a real CSV for just this month so the archived artefact matches the batch.
  const csv = Papa.unparse(rows, { columns: headers })
  const bytes = Buffer.from(csv, 'utf8')
  const sha256 = createHash('sha256').update(bytes).digest('hex')

  // Already committed? Nothing to do — the transform is idempotent, but there is
  // no point re-doing the work.
  const { data: done } = await db
    .schema('raw').from('import_batch')
    .select('batch_id').eq('file_sha256', sha256).eq('state', 'committed').maybeSingle()
  if (done) {
    console.log(`  already imported as batch #${done.batch_id} — skipping`)
    continue
  }

  // A PREVIOUS ATTEMPT that never committed (timed out, crashed, killed) leaves a
  // batch row behind. file_sha256 is UNIQUE, so a naive retry would die on the
  // constraint instead of retrying. Clear the wreckage first — ON DELETE CASCADE
  // takes the landed raw rows and rejects with it. This makes the script safe to
  // re-run as many times as needed, which is exactly what you want from a job
  // that can fail halfway.
  const { data: stale } = await db
    .schema('raw').from('import_batch')
    .select('batch_id, state').eq('file_sha256', sha256).maybeSingle()
  if (stale) {
    console.log(`  clearing incomplete batch #${stale.batch_id} (state: ${stale.state})`)
    await db.schema('raw').from('import_batch').delete().eq('batch_id', stale.batch_id)
  }

  const path = `imports/backfill-${month}-${sha256.slice(0, 8)}.csv.gz`
  const { error: upErr } = await db.storage
    .from('imports')
    .upload(path, gzipSync(bytes), { contentType: 'application/gzip', upsert: true })
  if (upErr) throw new Error(`archive failed: ${upErr.message}`)

  const { data: batch, error: bErr } = await db
    .schema('raw').from('import_batch')
    .insert({
      file_name: `${month} (split from ${file.split('/').pop()})`,
      file_sha256: sha256,
      file_bytes: bytes.length,
      storage_path: path,
      state: 'validating',
      rows_in_file: rows.length,
    })
    .select('batch_id').single()
  if (bErr) throw new Error(`batch insert failed: ${bErr.message}`)

  const batchId = batch.batch_id
  process.stdout.write(`  landing ${rows.length.toLocaleString()} raw rows`)

  const raw = rows.map((row, i) => {
    const out = { batch_id: batchId, line_no: i + 2 }
    for (const [header, col] of Object.entries(HEADER_TO_COLUMN)) out[col] = row[header] ?? null
    return out
  })
  for (let i = 0; i < raw.length; i += CHUNK) {
    const { error } = await db.schema('raw').from('member_export_raw').insert(raw.slice(i, i + CHUNK))
    if (error) throw new Error(`raw insert failed: ${error.message}`)
    process.stdout.write('.')
  }
  process.stdout.write('\n')

  const { data: tr, error: tErr } = await db.schema('core').rpc('transform_batch', { p_batch_id: batchId })
  if (tErr) throw new Error(`transform failed: ${tErr.message}`)

  const r = Array.isArray(tr) ? tr[0] : tr
  totalLoaded += r.rows_loaded
  totalRejected += r.rows_rejected
  console.log(`  ✓ batch #${batchId}: ${r.rows_loaded.toLocaleString()} loaded, ${r.rows_rejected} rejected`)
}

// ---- reconcile -------------------------------------------------------------
console.log('\n─────────────────────────────────────────────')
const { data: health } = await db.schema('mart').from('v_data_health').select('*').single()

console.log('RECONCILIATION')
console.log(`  people          ${String(health.people).padStart(8)}   (expected 17,545)`)
console.log(`  memberships     ${String(health.memberships).padStart(8)}   (expected 18,081)`)
console.log(`  snapshot rows   ${String(health.snapshot_rows).padStart(8)}   (expected 45,415)`)
console.log(`  months loaded   ${String(health.months_loaded).padStart(8)}   (expected 3)`)
console.log(`  months lost     ${String(health.months_lost).padStart(8)}   (expected 5 — Jan–May 26)`)
console.log(`  rejected rows   ${String(health.rejected_rows_all_time).padStart(8)}`)

const ok =
  health.snapshot_rows === 45415 && health.people === 17545 && health.memberships === 18081

console.log(
  ok
    ? '\n✅ Backfill reconciles exactly against the local profile of the CSV.'
    : '\n⚠️  Counts differ from the expected profile. Investigate before trusting any report.',
)
process.exit(ok ? 0 : 1)

/**
 * Validates .env.local and proves we can actually reach the database.
 *
 * Run this BEFORE db:push / backfill. A wrong key here surfaces later as a
 * confusing permissions error three steps downstream, so we check it up front
 * and say plainly what is wrong.
 *
 *   npm run check:env
 */

import { readFileSync, existsSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`)
const bad = (m) => console.log(`  \x1b[31m✗\x1b[0m ${m}`)
const info = (m) => console.log(`    \x1b[2m${m}\x1b[0m`)

console.log('\nChecking .env.local\n')

if (!existsSync('.env.local')) {
  bad('.env.local does not exist. Run:  cp .env.example .env.local')
  process.exit(1)
}

const env = {}
for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim()
}

let failed = false
const need = (name, test, hint) => {
  const v = env[name]
  if (!v || v.includes('<<<') || v.includes('PASTE')) {
    bad(`${name} — still a placeholder`)
    info(hint)
    failed = true
    return null
  }
  if (test && !test(v)) {
    bad(`${name} — value looks wrong`)
    info(hint)
    info(`got: ${v.slice(0, 28)}…`)
    failed = true
    return null
  }
  ok(`${name}`)
  return v
}

// Easy mistake: copying the REST *endpoint* (…/rest/v1/) instead of the project
// URL. The client appends /rest/v1 itself, so that yields /rest/v1/rest/v1 and
// every request 404s. Call it out by name rather than saying "looks wrong".
if (env.NEXT_PUBLIC_SUPABASE_URL?.includes('/rest/v1')) {
  bad('NEXT_PUBLIC_SUPABASE_URL includes /rest/v1 — that is the REST endpoint, not the project URL')
  info('The client appends /rest/v1 itself. Drop everything after .supabase.co')
  info(`fix:  ${env.NEXT_PUBLIC_SUPABASE_URL.split('/rest/v1')[0]}`)
  process.exit(1)
}

const url = need(
  'NEXT_PUBLIC_SUPABASE_URL',
  (v) => /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(v),
  'Project Settings -> Data API -> Project URL. Should look like https://xxxx.supabase.co',
)

const pub = need(
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  (v) => v.startsWith('sb_publishable_') || v.startsWith('eyJ'),
  'Project Settings -> API Keys -> "Publishable key" -> copy icon. Starts with sb_publishable_',
)

const secret = need(
  'SUPABASE_SECRET_KEY',
  (v) => v.startsWith('sb_secret_') || v.startsWith('eyJ'),
  'Project Settings -> API Keys -> "Secret keys" -> click the EYE icon to reveal, then copy. Starts with sb_secret_',
)

// The classic, painful mix-up: the two keys swapped.
if (pub && pub.startsWith('sb_secret_')) {
  bad('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY holds the SECRET key!')
  info('That would ship a full-access key to every browser. Swap them.')
  failed = true
}
if (secret && secret.startsWith('sb_publishable_')) {
  bad('SUPABASE_SECRET_KEY holds the PUBLISHABLE key. Swap them.')
  failed = true
}

if (failed) {
  console.log('\n\x1b[31mNot ready.\x1b[0m Fix the above, then run this again.\n')
  process.exit(1)
}

// ---- prove we can actually talk to the project --------------------------
console.log('\nTesting the connection\n')

const base = url.replace(/\/$/, '')

// NB: do NOT probe /rest/v1/ with the publishable key. That root path serves the
// OpenAPI schema and Supabase restricts it to SECRET keys only — it answers
// "Only secret API keys can be used for this endpoint" with a 401, which looks
// exactly like a bad key and isn't. /auth/v1/health is the honest liveness probe.
try {
  const res = await fetch(`${base}/auth/v1/health`, { headers: { apikey: pub } })
  if (res.status === 401 || res.status === 403) {
    bad(`Publishable key rejected (HTTP ${res.status}). Is it from THIS project?`)
    process.exit(1)
  }
  ok(`Reached ${base} with the publishable key (HTTP ${res.status})`)
} catch (e) {
  bad(`Could not reach ${base} — ${e.message}`)
  info('Check the Project URL, and that the project has finished provisioning.')
  process.exit(1)
}

// service_role must be able to see the raw schema; nobody else may.
const admin = createClient(base, secret, { auth: { persistSession: false } })
const { error } = await admin.schema('raw').from('import_batch').select('batch_id').limit(1)

if (error) {
  // Any of these mean "the schema simply isn't there yet" — which is the normal
  // state before db:push, not a bad key.
  if (/invalid schema|does not exist|schema must be one of|find the table/i.test(error.message)) {
    ok('Secret key works — schema not pushed yet (expected at this stage)')
    console.log('\n\x1b[32mReady.\x1b[0m Next:\n')
    console.log('  npx supabase login')
    console.log(`  npx supabase link --project-ref ${base.match(/\/\/([a-z0-9-]+)\./)[1]}`)
    console.log('  npm run db:push')
    console.log('  npm run backfill\n')
    process.exit(0)
  }
  bad(`Secret key could not read raw.import_batch — ${error.message}`)
  process.exit(1)
}

ok('Secret key works and the schema is already pushed')

const { data: health } = await admin.schema('mart').from('v_data_health').select('*').maybeSingle()
if (health) {
  console.log('\nCurrent state:')
  console.log(`  months loaded  ${health.months_loaded}`)
  console.log(`  people         ${Number(health.people).toLocaleString()}`)
  console.log(`  snapshot rows  ${Number(health.snapshot_rows).toLocaleString()}`)
  if (health.snapshot_rows === 0) {
    console.log('\n\x1b[32mReady.\x1b[0m Next:  npm run backfill\n')
  } else {
    console.log('\n\x1b[32mAll set.\x1b[0m Next:  npm run dev\n')
  }
}

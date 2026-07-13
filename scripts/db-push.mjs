/**
 * Push the migrations using SUPABASE_DB_URL directly.
 *
 * Avoids `supabase login` + `supabase link`, which need an interactive browser
 * flow and a personal access token. `supabase db push --db-url` does the same
 * job with just the connection string.
 *
 *   npm run db:push
 */

import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

if (!existsSync('.env.local')) {
  console.error('\n✗ .env.local not found. Run:  cp .env.example .env.local\n')
  process.exit(1)
}

const env = {}
for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim()
}

const raw = env.SUPABASE_DB_URL

if (!raw || raw.includes('<<<') || raw.includes('PASTE')) {
  console.error(`
✗ SUPABASE_DB_URL is not set in .env.local

  Supabase Dashboard -> "Connect" (top bar) -> Connection string -> URI
  Choose the SESSION POOLER uri if offered.

  Then replace [YOUR-PASSWORD] with your database password.
`)
  process.exit(1)
}

// The password must be percent-encoded inside a URI. This is the single most
// common reason a push fails with a baffling auth error, so check it up front
// and fix it ourselves rather than making the user debug URI escaping.
let url = raw
// GREEDY up to the LAST '@'. A password may itself contain '@' (e.g.
// "WeKongsi2026@@"), so splitting on the FIRST '@' silently grabs the wrong
// password and produces a baffling auth failure. The host cannot contain '@',
// so the last one is always the real user:pass@host separator.
const m = raw.match(/^(postgresql:\/\/[^:@]+:)(.*)@([^@]+)$/)
if (m) {
  const [, head, pwd, hostPart] = m
  const tail = '@' + hostPart
  if (pwd.includes('[') || pwd.toUpperCase().includes('YOUR-PASSWORD')) {
    console.error(`
✗ You left the password placeholder in SUPABASE_DB_URL

  Replace [YOUR-PASSWORD] with your actual database password.
  Forgotten it?  Project Settings -> Database -> Reset database password.
`)
    process.exit(1)
  }
  const encoded = encodeURIComponent(decodeURIComponent(pwd))
  if (encoded !== pwd) {
    console.log('  note: percent-encoding special characters in the password')
    url = head + encoded + tail
  }
}

const host = url.match(/@([^:/]+)/)?.[1] ?? '?'
console.log(`\nPushing migrations to ${host}\n`)

if (/^db\.[a-z0-9]+\.supabase\.co$/.test(host)) {
  console.log('  ⚠️  This is the DIRECT connection host, which is IPv6-only on new')
  console.log('      projects. If this hangs or times out, go back to the dashboard')
  console.log('      and copy the SESSION POOLER connection string instead.\n')
}

const r = spawnSync(
  'npx',
  ['--yes', 'supabase@latest', 'db', 'push', '--db-url', url, '--include-all'],
  { stdio: 'inherit' },
)

if (r.status !== 0) {
  console.error(`
✗ Push failed.

  Common causes:
    · Wrong database password        -> Project Settings -> Database -> Reset
    · Used the direct (IPv6) host    -> use the Session pooler URI instead
    · Special chars in the password  -> we percent-encode automatically, but
                                        check you copied the whole string
`)
  process.exit(r.status ?? 1)
}

console.log(`
✅ Migrations pushed.

Next:
  npm run backfill      # load the 3 snapshots from your CSV
`)

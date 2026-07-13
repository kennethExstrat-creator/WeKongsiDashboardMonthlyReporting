import 'server-only'

import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'
import { cookies } from 'next/headers'

/**
 * Two clients, and the distinction is the whole security model.
 *
 *   supabaseServer()  — acts AS THE LOGGED-IN USER. RLS applies. Use this for
 *                       everything the UI reads.
 *
 *   supabaseAdmin()   — service_role. BYPASSES RLS ENTIRELY. Only the import
 *                       pipeline needs it, because only it writes to `raw`,
 *                       which is not exposed to PostgREST at all.
 *
 * The service_role key must never reach the browser. `import 'server-only'`
 * makes that a build error rather than a code review you have to remember to do:
 * if any client component ever imports this file, the build fails.
 */

function requiredEnv(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(
      `Missing environment variable ${name}. Copy .env.example to .env.local and fill it in.`,
    )
  }
  return value
}

/**
 * Supabase issues new-style keys (sb_publishable_… / sb_secret_…). Older projects
 * have the legacy anon / service_role JWTs. Both are accepted here — the new names
 * win, the legacy ones are the fallback.
 *
 * NEXT_PUBLIC_* vars are inlined at build time, so each must be referenced
 * statically. Do not rewrite these as process.env[someVariable] — that silently
 * yields undefined in the browser bundle.
 */
export const PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

export const SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY

/** Request-scoped client bound to the user's session. RLS enforced. */
export async function supabaseServer() {
  const cookieStore = await cookies()

  return createServerClient(
    requiredEnv('NEXT_PUBLIC_SUPABASE_URL', process.env.NEXT_PUBLIC_SUPABASE_URL),
    requiredEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', PUBLISHABLE_KEY),
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (toSet) => {
          try {
            toSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            )
          } catch {
            // called from a Server Component — middleware refreshes the session
          }
        },
      },
    },
  )
}

/**
 * service_role. Bypasses RLS. Server-side only, and only for ingestion.
 *
 * Never pass user input into a query built with this client without validating
 * it first — RLS is not there to catch your mistakes here.
 */
export function supabaseAdmin() {
  return createClient(
    requiredEnv('NEXT_PUBLIC_SUPABASE_URL', process.env.NEXT_PUBLIC_SUPABASE_URL),
    requiredEnv('SUPABASE_SECRET_KEY', SECRET_KEY),
    {
      auth: { persistSession: false, autoRefreshToken: false },
      db: { schema: 'public' },
    },
  )
}

'use client'

import { createBrowserClient } from '@supabase/ssr'

/**
 * Browser client. Anon key only — RLS is what protects the data.
 *
 * There is deliberately no service_role path here. If you find yourself wanting
 * one, the operation belongs in a server action instead.
 */
export function supabaseBrowser() {
  // Both names are referenced statically so Next inlines each into the browser
  // bundle. New-style publishable key wins; legacy anon key is the fallback.
  const key =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  return createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key!)
}

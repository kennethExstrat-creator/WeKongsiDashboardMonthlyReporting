import type { Metadata } from 'next'
import { Red_Hat_Display, JetBrains_Mono } from 'next/font/google'

import './globals.css'
import { OverdueBanner } from '@/components/OverdueBanner'
import { Sidebar, type SidebarUser } from '@/components/Sidebar'
import { supabaseServer } from '@/lib/supabase/server'

const redHat = Red_Hat_Display({ variable: '--font-red-hat', subsets: ['latin'] })
const jetbrains = JetBrains_Mono({ variable: '--font-jetbrains', subsets: ['latin'] })

export const metadata: Metadata = {
  title: 'WeKongsi Reporting',
  description: 'Member reporting for the WeKongsi medical cost-sharing community.',
}

/**
 * Who is looking at this page — resolved once, on the server, and handed to the
 * sidebar as props. The rail is a client component (it needs usePathname), so
 * doing this here is what keeps the auth call out of the browser bundle.
 *
 * Fails CLOSED and SILENTLY: not configured, not signed in, no profile row, an
 * unreadable role — all return null, and a null user renders the app without
 * the shell. That is not a fallback, it is the login screen's layout: /login is
 * a route inside this tree, and a signed-out visitor must not see a nav rail
 * with their name on it.
 *
 * Always .schema('core') — an unqualified .from('profile') hits public.profile,
 * which does not exist.
 */
async function currentUser(): Promise<SidebarUser | null> {
  try {
    const sb = await supabaseServer()
    const {
      data: { user },
    } = await sb.auth.getUser()
    if (!user) return null

    // The role is display-only here. Every access decision is made by RLS in the
    // database — nothing on this page is gated by what this string says.
    const { data } = await sb
      .schema('core')
      .from('profile')
      .select('role')
      .eq('user_id', user.id)
      .maybeSingle()

    const role = (data as { role?: string } | null)?.role ?? 'viewer'

    const meta = user.user_metadata as { full_name?: string; name?: string } | null
    const email = user.email ?? ''
    const name = meta?.full_name ?? meta?.name ?? (email ? email.split('@')[0] : 'Signed in')

    return { name, email, role }
  } catch {
    // Supabase not configured. Render the app unauthenticated rather than 500.
    return null
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await currentUser()

  return (
    <html lang="en" className={`${redHat.variable} ${jetbrains.variable} h-full`}>
      <body className="min-h-full bg-bg text-ink">
        {user ? (
          <div className="flex min-h-svh">
            <Sidebar user={user} />

            {/* The wash lives on the CONTENT column, not on <body> — the sidebar
                is flat white in the portal, and a gradient sliding under it
                would muddy the rail. */}
            <div className="wk-wash flex min-w-0 flex-1 flex-col">
              <main className="mx-auto w-full max-w-[1440px] flex-1 px-8 py-8">
                {/* A missed month is a month lost forever — the source keeps no
                    history. So this sits at the top of EVERY screen, not just
                    the import page. */}
                <OverdueBanner />
                {children}
              </main>

              {/* text-muted, not text-faint: #8792A6 on the page wash is 2.99:1 and
                  fails AA. A legal/PDPA notice is the last thing that should be
                  unreadable. text-muted is 4.73:1 here, 8.38:1 in dark. */}
              <footer className="mx-auto w-full max-w-[1440px] px-8 pb-6 pt-2 text-xs text-muted">
                Contains PDPA-regulated personal and health data. Access is logged.
              </footer>
            </div>
          </div>
        ) : (
          children
        )}
      </body>
    </html>
  )
}

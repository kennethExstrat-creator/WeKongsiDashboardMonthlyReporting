import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

/**
 * Session refresh + route protection.
 *
 * This runs on every request that isn't a static asset. It does two jobs:
 *
 *   1. Refreshes the Supabase session. Access tokens are short-lived; without a
 *      refresh here, Server Components would start seeing a logged-out user
 *      mid-session. The cookie dance below is what carries the rotated tokens
 *      back to the browser — it is easy to break and easy to get subtly wrong,
 *      so it follows the canonical @supabase/ssr pattern exactly.
 *
 *   2. Denies by default. Everything is protected except /login and /auth/*.
 *
 * ANON KEY ONLY. The service_role key must never appear in middleware — this
 * bundle runs at the edge on every request and has no business bypassing RLS.
 */

/** Public surface. Everything else requires a session. */
function isPublicPath(pathname: string): boolean {
  return pathname === '/login' || pathname.startsWith('/auth/')
}

/**
 * Only ever redirect to a path on this origin.
 *
 * A prefix check alone is not enough: the WHATWG URL parser strips ASCII
 * tab/CR/LF *before* parsing, so "/<TAB>//evil.example" passes a naive
 * startsWith('//') guard and then collapses into "//evil.example" — a
 * protocol-relative URL on someone else's origin. Strip the controls first, then
 * check the prefix, then confirm the resolved origin is still ours.
 *
 * The input here is request.nextUrl.pathname, which Next has already normalised,
 * so this is belt-and-braces rather than a live hole — but this value is handed
 * to /login as ?next, and the guard has to hold on its own merits.
 */
function safeNext(pathname: string, search: string, origin: string): string {
  const cleaned = Array.from(`${pathname}${search}`)
    .filter((ch) => {
      const cp = ch.charCodeAt(0)
      return cp > 0x1f && cp !== 0x7f // drop C0 controls (incl. TAB/CR/LF) and DEL
    })
    .join('')
  if (!cleaned.startsWith('/') || cleaned.startsWith('//') || cleaned.startsWith('/\\')) {
    return '/'
  }

  try {
    const resolved = new URL(cleaned, origin)
    if (resolved.origin !== origin) return '/'
    return `${resolved.pathname}${resolved.search}`
  } catch {
    return '/'
  }
}

/** Send an unauthenticated visitor to /login, remembering where they were headed. */
function toLogin(request: NextRequest): NextResponse {
  const { pathname, search, origin } = request.nextUrl
  const redirectUrl = request.nextUrl.clone()
  redirectUrl.pathname = '/login'
  redirectUrl.search = ''
  if (pathname !== '/') {
    redirectUrl.searchParams.set('next', safeNext(pathname, search, origin))
  }
  return NextResponse.redirect(redirectUrl)
}

export async function middleware(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  // New-style publishable key wins; legacy anon key is the fallback. Both are
  // referenced statically so Next inlines each at build time.
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  // Not configured (fresh clone with no .env.local — or, far worse, a deploy where
  // the vars are missing or misspelled).
  //
  // Do NOT wave everything through here. This middleware is the ONLY auth gate in
  // the app; Server Components do not independently re-check. "No env, so no data
  // to protect" holds for a fresh clone and fails badly for a misconfigured
  // production deploy, where the database is very much real and the gate has just
  // been switched off silently.
  //
  // Fail closed, but stay bootable: public paths still serve, and everything else
  // lands on /login, which renders its own "not configured" notice.
  if (!url || !anonKey) {
    if (isPublicPath(request.nextUrl.pathname)) {
      return NextResponse.next({ request })
    }
    return toLogin(request)
  }

  // This response object is what we ultimately return. When Supabase rotates a
  // token it hands us cookies via setAll, and they must be written onto THIS
  // object — a response created any other way drops them and the browser never
  // learns about the new session.
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookiesToSet) => {
        // Update the *request* cookies so anything downstream in this same pass
        // sees the fresh session...
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
        // ...then rebuild the response from the mutated request and mirror the
        // cookies onto it so they reach the browser.
        supabaseResponse = NextResponse.next({ request })
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options),
        )
      },
    },
  })

  // Do not put code between createServerClient and getUser(). Anything that
  // touches cookies in between races the refresh and produces users who get
  // randomly logged out — the classic, miserable-to-debug failure of this file.
  //
  // getUser(), not getSession(): getSession() trusts whatever the cookie says,
  // getUser() revalidates the JWT against the auth server. In an authorisation
  // check, only the second one is worth anything.
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { pathname } = request.nextUrl

  // Unauthenticated and asking for a protected screen -> bounce to /login,
  // remembering where they were headed so sign-in can return them there.
  if (!user && !isPublicPath(pathname)) {
    const redirect = toLogin(request)
    // Carry over any cookies Supabase just set (e.g. clearing a stale session),
    // otherwise the browser keeps a dead cookie and we loop.
    supabaseResponse.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie))
    return redirect
  }

  // Already signed in? /login has nothing to offer you.
  if (user && pathname === '/login') {
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = '/'
    redirectUrl.search = ''

    const redirect = NextResponse.redirect(redirectUrl)
    supabaseResponse.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie))
    return redirect
  }

  // Must be returned as-is. Building a fresh NextResponse here would discard
  // the refreshed auth cookies.
  return supabaseResponse
}

export const config = {
  matcher: [
    /**
     * Everything except:
     *   - _next/static, _next/image  (build output)
     *   - favicon.ico
     *   - image files — notably /brand/wekongsi-logo.png, which the login page
     *     needs to load while the visitor is still unauthenticated.
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico)$).*)',
  ],
}
